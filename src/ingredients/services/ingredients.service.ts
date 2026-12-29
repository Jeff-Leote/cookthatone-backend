import {
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Ingredient, Prisma, Unit } from '@prisma/client';
import { PrismaService } from '../../prisma/services/prisma.service';
import { capitalizeFirst } from '../../common/capitalize';
import { ACCESS_DENIED_MESSAGE } from '../../common/messages';
import {
  limitLockWait,
  lockUserStock,
  rethrowConcurrencyConflict,
  rethrowLockWaitTimeout,
} from '../../common/concurrency';
import { UserWriteQueue } from '../../common/user-write-queue';
import {
  buildCatalogIndex,
  findInCatalog,
  normalizeIngredientName,
} from '../../recipe-import/parsers/catalog-matcher';
import {
  areUnitsCompatible,
  convertQuantity,
  isMassVolumePair,
  unitLabel,
} from '../../common/units';
import { CreateIngredientDto } from '../dtos/create-ingredient.dto';
import { UpdateIngredientDto } from '../dtos/update-ingredient.dto';

const UNIQUE_CONSTRAINT_VIOLATION = 'P2002';
const RECORD_NOT_FOUND = 'P2025';
const FOREIGN_KEY_CONSTRAINT_VIOLATION = 'P2003';

@Injectable()
export class IngredientsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly userWrites: UserWriteQueue,
  ) {}

  findAll(userId: string) {
    return this.prisma.ingredient.findMany({
      where: { userId },
      orderBy: { name: 'asc' },
    });
  }

  async create(userId: string, dto: CreateIngredientDto) {
    try {
      return await this.prisma.ingredient.create({
        data: {
          userId,
          name: dto.name,
          defaultUnit: dto.defaultUnit,
          gramsPerTablespoon: dto.gramsPerTablespoon,
        },
      });
    } catch (error) {
      throw this.translateDuplicate(error);
    }
  }

  // Le nom est unique par utilisateur à la casse, aux accents, à « œ » et au
  // pluriel simple près (index sur ingredient_match_key(name), #145) : le code
  // ne refait pas ce contrôle, la base le garantit même entre deux requêtes
  // simultanées. Une violation devient un conflit lisible sans le détail de la
  // base (qui contient le nom normalisé) ; toute autre erreur remonte telle quelle.
  private translateDuplicate(error: unknown): unknown {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === UNIQUE_CONSTRAINT_VIOLATION
    ) {
      return new ConflictException('Cet ingrédient existe déjà');
    }
    return error;
  }

  // Ligne supprimée entre la lecture et l'écriture : même réponse qu'un
  // ingrédient inconnu, plutôt qu'une erreur 500.
  private translateMissing(error: unknown): unknown {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === RECORD_NOT_FOUND
    ) {
      return new NotFoundException('Ingrédient introuvable');
    }
    return error;
  }

  // Rapproche chaque nom du catalogue de l'utilisateur (même règle que l'aperçu
  // d'import : casse, accents et pluriel simple ignorés) et crée d'un seul
  // coup ceux qui manquent, avec une majuscule initiale. Tout passe par le
  // client fourni, pour s'inscrire dans la transaction de l'appelant. Le
  // résultat suit l'ordre des demandes ; deux noms qui se rapprochent donnent le
  // même ingrédient, créé une fois. Une violation d'unicité (création
  // simultanée du même nom) remonte telle quelle : l'appelant décide de relancer.
  async findOrCreateManyWithTx(
    tx: Prisma.TransactionClient,
    userId: string,
    requests: { name: string; defaultUnit: Unit }[],
  ): Promise<{ ingredients: Ingredient[]; created: Ingredient[] }> {
    const catalog = await tx.ingredient.findMany({
      where: { userId },
      orderBy: { name: 'asc' },
    });
    const index = buildCatalogIndex(catalog);

    const missing = new Map<string, { name: string; defaultUnit: Unit }>();
    for (const request of requests) {
      const key = normalizeIngredientName(request.name);
      if (!index.has(key) && !missing.has(key)) {
        missing.set(key, {
          name: capitalizeFirst(request.name),
          defaultUnit: request.defaultUnit,
        });
      }
    }

    const created: Ingredient[] = [];
    if (missing.size > 0) {
      const rows = await tx.ingredient.createManyAndReturn({
        data: [...missing.values()].map((item) => ({ userId, ...item })),
      });
      const rowByName = new Map(rows.map((row) => [row.name, row]));
      for (const [key, item] of missing) {
        const row = rowByName.get(item.name);
        if (!row) throw new Error('Ingrédient créé introuvable');
        index.set(key, row);
        created.push(row);
      }
    }

    return {
      ingredients: requests.map((request) => {
        const ingredient = findInCatalog(index, request.name);
        if (!ingredient) throw new Error('Ingrédient rapproché introuvable');
        return ingredient;
      }),
      created,
    };
  }

  // Publique : les modules qui reçoivent un identifiant d'ingrédient (stock,
  // recettes, import) passent par ce contrôle plutôt que de lire la table, comme
  // pour `RecipesService.ensureOwnedRecipe`. Identifiant inconnu : 404 ;
  // ingrédient d'un autre utilisateur : 403. Le client de la transaction de
  // l'appelant peut être fourni.
  async ensureOwnedIngredient(
    userId: string,
    id: string,
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<Ingredient> {
    const ingredient = await client.ingredient.findUnique({ where: { id } });
    if (!ingredient) {
      throw new NotFoundException('Ingrédient introuvable');
    }
    if (ingredient.userId !== userId) {
      throw new ForbiddenException(ACCESS_DENIED_MESSAGE);
    }
    return ingredient;
  }

  // Même contrôle pour une liste d'identifiants, en une seule lecture. Les
  // identifiants sont évalués dans l'ordre reçu (doublons ignorés) : le premier
  // inconnu (404) ou appartenant à un autre utilisateur (403) décide de la
  // réponse. Résultat : les ingrédients, indexés par identifiant.
  async ensureOwnedIngredients(
    userId: string,
    ids: string[],
    client: Prisma.TransactionClient = this.prisma,
  ): Promise<Map<string, Ingredient>> {
    const unique = [...new Set(ids)];
    if (unique.length === 0) return new Map();
    const rows = await client.ingredient.findMany({
      where: { id: { in: unique } },
    });
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const id of unique) {
      const ingredient = byId.get(id);
      if (!ingredient) {
        throw new NotFoundException('Ingrédient introuvable');
      }
      if (ingredient.userId !== userId) {
        throw new ForbiddenException(ACCESS_DENIED_MESSAGE);
      }
    }
    return byId;
  }

  // L'unité d'un ingrédient est modifiable. Dans la même famille (g et kg),
  // le stock est converti. D'une famille à l'autre (g et ml), il faut
  // l'équivalence de l'ingrédient (poids d'une cuillère à soupe) ; sans elle,
  // le changement est refusé tant que l'ingrédient est utilisé, plutôt que
  // d'inventer une équivalence. Le nom se corrige aussi (faute d'orthographe) :
  // les recettes, le stock et les courses pointent vers l'ingrédient par son
  // identifiant et affichent donc le nouveau nom sans autre écriture. Changer
  // seulement la casse reste permis : la ligne n'entre pas en conflit avec
  // elle-même.
  async update(userId: string, id: string, dto: UpdateIngredientDto) {
    try {
      return await this.applyUpdate(userId, id, dto);
    } catch (error) {
      throw this.translateMissing(this.translateDuplicate(error));
    }
  }

  private async applyUpdate(
    userId: string,
    id: string,
    dto: UpdateIngredientDto,
  ) {
    const ingredient = await this.ensureOwnedIngredient(userId, id);

    const newUnit = dto.defaultUnit ?? ingredient.defaultUnit;
    const newEquivalence =
      dto.gramsPerTablespoon ?? ingredient.gramsPerTablespoon;
    const newName = dto.name ?? ingredient.name;
    const nameChanges = newName !== ingredient.name;
    const unitChanges = newUnit !== ingredient.defaultUnit;
    const equivalenceChanges = newEquivalence !== ingredient.gramsPerTablespoon;
    if (!unitChanges && !equivalenceChanges && !nameChanges) {
      return ingredient;
    }
    if (!unitChanges) {
      return this.prisma.ingredient.update({
        where: { id },
        data: {
          ...(nameChanges ? { name: newName } : {}),
          ...(equivalenceChanges ? { gramsPerTablespoon: newEquivalence } : {}),
        },
      });
    }

    if (!areUnitsCompatible(ingredient.defaultUnit, newUnit, newEquivalence)) {
      // Seules les utilisations qui deviendraient incohérentes bloquent : une
      // ligne déjà dans une unité compatible avec la nouvelle unité ne pose
      // aucun problème.
      const incompatible = (unit: Unit) =>
        !areUnitsCompatible(unit, newUnit, newEquivalence);
      const [recipeLines, stockRows, validatedItems] = await Promise.all([
        this.prisma.recipeIngredient.findMany({
          where: { ingredientId: id },
          select: { unit: true, recipe: { select: { title: true } } },
        }),
        this.prisma.stock.findMany({
          where: { ingredientId: id },
          select: { unit: true },
        }),
        this.prisma.shoppingItem.findMany({
          where: { ingredientId: id, list: { validated: true } },
          select: { unit: true },
        }),
      ]);
      const blockingLines = recipeLines.filter((line) =>
        incompatible(line.unit),
      );
      const blockingStock = stockRows.filter((row) => incompatible(row.unit));
      const blockingItems = validatedItems.filter((item) =>
        incompatible(item.unit),
      );
      if (
        blockingLines.length + blockingStock.length + blockingItems.length >
        0
      ) {
        const titles = [
          ...new Set(blockingLines.map((line) => `« ${line.recipe.title} »`)),
        ]
          .slice(0, 3)
          .join(', ');
        const usage = [
          blockingLines.length > 0
            ? `${blockingLines.length} ligne(s) de recette ${titles}`
            : null,
          blockingStock.length > 0 ? 'le stock' : null,
          blockingItems.length > 0 ? 'des listes de courses validées' : null,
        ]
          .filter(Boolean)
          .join(', ');
        const tip = isMassVolumePair(ingredient.defaultUnit, newUnit)
          ? " Renseigne d'abord l'équivalence de l'ingrédient (poids d'une cuillère à soupe)."
          : " Corrige d'abord ces lignes (change leur unité dans la recette ou dans le stock).";
        throw new ConflictException(
          `Impossible de passer « ${ingredient.name} » de ${unitLabel(ingredient.defaultUnit)} à ${unitLabel(newUnit)} : il est utilisé (${usage}) dans une unité sans équivalent.${tip}`,
        );
      }
    }

    // Les contrôles ci-dessus sont faits : seule la conversion du stock passe
    // par la file des écritures de stock de l'utilisateur. Une attente de
    // verrou trop longue donne un 503 ; les autres erreurs gardent leur
    // traduction (ingrédient supprimé en 404, nom pris en 409).
    return this.userWrites.run(userId, () =>
      this.prisma
        .$transaction(async (tx) => {
          // Attente des verrous bornée, puis verrou de stock de l'utilisateur avant
          // de lire les lignes à convertir : une validation de repas ou de liste de
          // courses simultanée ne peut ni lire l'ancienne unité ni écraser la
          // quantité convertie.
          await limitLockWait(tx);
          await lockUserStock(tx, userId);
          const stocks = await tx.stock.findMany({
            where: { ingredientId: id },
          });
          try {
            for (const stock of stocks) {
              const converted = convertQuantity(
                stock.quantity,
                stock.unit,
                newUnit,
                newEquivalence,
              );
              if (converted === null) {
                throw new ConflictException(
                  `Le stock de « ${ingredient.name} » est en ${unitLabel(stock.unit)}, sans équivalent en ${unitLabel(newUnit)} : corrige-le d'abord`,
                );
              }
              if (converted > 0) {
                await tx.stock.update({
                  where: { id: stock.id },
                  data: { quantity: converted, unit: newUnit },
                });
              } else {
                await tx.stock.delete({ where: { id: stock.id } });
              }
            }
          } catch (error) {
            // Une ligne de stock disparue ou un interblocage donne un 409 propre ;
            // seul l'ingrédient supprimé (écriture ci-dessous) reste un 404.
            rethrowConcurrencyConflict(error);
          }
          return tx.ingredient.update({
            where: { id },
            data: {
              ...(nameChanges ? { name: newName } : {}),
              defaultUnit: newUnit,
              gramsPerTablespoon: newEquivalence,
            },
          });
        })
        .catch(rethrowLockWaitTimeout),
    );
  }

  async remove(userId: string, id: string) {
    await this.ensureOwnedIngredient(userId, id);

    try {
      await this.prisma.ingredient.delete({ where: { id } });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === FOREIGN_KEY_CONSTRAINT_VIOLATION
      ) {
        throw new ConflictException(
          'Cet ingrédient est utilisé dans une recette ou dans le stock',
        );
      }
      // Supprimé entre le contrôle et l'écriture (P2025) : 404 plutôt que 500.
      throw this.translateMissing(error);
    }
  }
}
