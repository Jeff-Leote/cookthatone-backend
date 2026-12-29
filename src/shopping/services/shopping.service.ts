import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Unit } from '@prisma/client';
import { PrismaService } from '../../prisma/services/prisma.service';
import {
  compareIds,
  limitLockWait,
  lockUserStock,
  rethrowStockWriteFailure,
} from '../../common/concurrency';
import { UserWriteQueue } from '../../common/user-write-queue';
import {
  ACCESS_DENIED_MESSAGE,
  CONCURRENT_OPERATION_MESSAGE,
} from '../../common/messages';
import { splitIntoWeeks, type Week } from '../week-split';
import {
  convertQuantity,
  isMassVolumePair,
  roundQuantity,
  unitLabel,
} from '../../common/units';
import { GenerateShoppingListDto } from '../dtos/generate-shopping-list.dto';
import { UpdateShoppingItemDto } from '../dtos/update-shopping-item.dto';

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Le nom de la contrainte d'exclusion GiST posee en migration (voir
// prisma/migrations/*_shopping_list_date_range) : filet de sécurité si deux
// requêtes concurrentes passent toutes les deux le pre-check applicatif.
const NO_OVERLAP_CONSTRAINT = 'shopping_lists_no_overlap';

const ALREADY_VALIDATED_REGENERATE_MESSAGE =
  'Cette liste de courses est déjà validée, dévalidez-la avant de la régénérer';

function formatDateFr(date: Date): string {
  return new Intl.DateTimeFormat('fr-FR', {
    day: 'numeric',
    month: 'long',
    year: 'numeric',
  }).format(date);
}

function toIsoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

type ShoppingListWithItems = Prisma.ShoppingListGetPayload<{
  include: { items: { include: { ingredient: true } } };
}>;

@Injectable()
export class ShoppingService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly userWrites: UserWriteQueue,
  ) {}

  findAll(userId: string) {
    return this.prisma.shoppingList.findMany({
      where: { userId },
      orderBy: { periodStart: 'desc' },
    });
  }

  async findOne(userId: string, id: string) {
    const list = await this.prisma.shoppingList.findUnique({
      where: { id },
      include: { items: { include: { ingredient: true } } },
    });
    if (!list) {
      throw new NotFoundException('Liste de courses introuvable');
    }
    if (list.userId !== userId) {
      throw new ForbiddenException(ACCESS_DENIED_MESSAGE);
    }
    return list;
  }

  // Une période de plusieurs semaines donne une liste par semaine (lundi au
  // dimanche), créées d'un coup : tout est enregistré ou rien. Le stock sert
  // d'abord aux premières semaines.
  async generate(userId: string, dto: GenerateShoppingListDto) {
    const { periodStart, periodEnd } = dto;
    if (periodEnd < periodStart) {
      throw new BadRequestException(
        'La date de fin doit être postérieure ou égale à la date de début',
      );
    }

    // Défense en profondeur : une entrée dont la recette n'est pas à
    // l'utilisateur n'est jamais lue.
    const entries = await this.prisma.calendarEntry.findMany({
      where: {
        userId,
        recipe: { userId },
        plannedDate: { gte: periodStart, lte: periodEnd },
      },
      include: { recipe: { include: { recipeIngredients: true } } },
    });

    // Chaque jour de la plage doit avoir au moins un repas programmé : une
    // liste de courses n'a pas de sens pour un jour sans recette planifiée.
    const plannedDays = new Set(
      entries.map((entry) => toIsoDate(entry.plannedDate)),
    );
    const dayCount =
      Math.round((periodEnd.getTime() - periodStart.getTime()) / MS_PER_DAY) +
      1;
    for (let i = 0; i < dayCount; i++) {
      const day = new Date(periodStart.getTime() + i * MS_PER_DAY);
      if (!plannedDays.has(toIsoDate(day))) {
        throw new BadRequestException(
          `Le ${formatDateFr(day)} n'a pas de recette programmée`,
        );
      }
    }

    const weeks = splitIntoWeeks(periodStart, periodEnd);

    // Une liste (non validée) couvrant exactement toute la période, créée avant
    // la découpe par semaine, est remplacée par les listes hebdomadaires.
    const legacy =
      weeks.length > 1
        ? await this.prisma.shoppingList.findFirst({
            where: { userId, periodStart, periodEnd },
          })
        : null;
    if (legacy?.validated) {
      throw new ConflictException(ALREADY_VALIDATED_REGENERATE_MESSAGE);
    }

    // Réutilise la liste d'une semaine si sa plage est exactement identique
    // (régénération), sinon vérifie qu'aucune autre liste du même utilisateur
    // ne couvre déjà un jour de cette semaine.
    const plans: { week: Week; existingId: string | null }[] = [];
    for (const week of weeks) {
      const existing = await this.prisma.shoppingList.findFirst({
        where: { userId, periodStart: week.start, periodEnd: week.end },
      });
      if (existing?.validated) {
        throw new ConflictException(ALREADY_VALIDATED_REGENERATE_MESSAGE);
      }

      const ignored = [existing?.id, legacy?.id].filter((id): id is string =>
        Boolean(id),
      );
      const overlapping = await this.prisma.shoppingList.findFirst({
        where: {
          userId,
          ...(ignored.length > 0 ? { id: { notIn: ignored } } : {}),
          periodStart: { lte: week.end },
          periodEnd: { gte: week.start },
        },
      });
      if (overlapping) {
        throw new ConflictException(
          `Cette période chevauche une liste de courses existante (${formatDateFr(overlapping.periodStart)} au ${formatDateFr(overlapping.periodEnd)})`,
        );
      }
      plans.push({ week, existingId: existing?.id ?? null });
    }

    const ingredientIds = [
      ...new Set(
        entries.flatMap((entry) =>
          entry.recipe.recipeIngredients.map((line) => line.ingredientId),
        ),
      ),
    ];

    const [stockEntries, ingredients] = await Promise.all([
      this.prisma.stock.findMany({
        where: { userId, ingredientId: { in: ingredientIds } },
      }),
      this.prisma.ingredient.findMany({
        where: { id: { in: ingredientIds }, userId },
      }),
    ]);
    const unitByIngredient = new Map(
      ingredients.map((ingredient) => [ingredient.id, ingredient.defaultUnit]),
    );
    const nameByIngredient = new Map(
      ingredients.map((ingredient) => [ingredient.id, ingredient.name]),
    );
    const equivalenceByIngredient = new Map(
      ingredients.map((ingredient) => [
        ingredient.id,
        ingredient.gramsPerTablespoon,
      ]),
    );
    // Un ingrédient absent du catalogue de l'utilisateur est refusé comme
    // ailleurs (recettes, stock), sans citer de nom.
    const referenceUnitOf = (ingredientId: string): Unit => {
      const unit = unitByIngredient.get(ingredientId);
      if (!unit) {
        throw new NotFoundException('Ingrédient introuvable');
      }
      return unit;
    };
    const hint = (a: Unit, b: Unit) =>
      isMassVolumePair(a, b)
        ? " (renseigne l'équivalence de l'ingrédient dans le catalogue)"
        : '';

    // L'unité de l'ingrédient est la référence : besoins et stock y sont
    // convertis avant d'être comparés. Deux unités sans équivalent (grammes
    // et cuillères) ne sont jamais additionnées : on le signale.
    const conflicts: string[] = [];

    const neededByWeek = weeks.map(() => new Map<string, number>());
    for (const entry of entries) {
      const weekIndex = weeks.findIndex(
        (week) =>
          entry.plannedDate >= week.start && entry.plannedDate <= week.end,
      );
      const needed = neededByWeek[weekIndex];
      // Les quantités de la recette sont définies pour son nombre de
      // portions de base ; on les met à l'échelle du nombre de portions
      // choisi pour ce repas précis.
      const ratio = entry.servings / entry.recipe.servings;
      for (const line of entry.recipe.recipeIngredients) {
        const referenceUnit = referenceUnitOf(line.ingredientId);
        const converted = convertQuantity(
          line.quantity * ratio,
          line.unit,
          referenceUnit,
          equivalenceByIngredient.get(line.ingredientId),
        );
        if (converted === null) {
          conflicts.push(
            `« ${nameByIngredient.get(line.ingredientId)} » est en ${unitLabel(line.unit)} dans « ${entry.recipe.title} » alors que son unité est ${unitLabel(referenceUnit)}${hint(line.unit, referenceUnit)}`,
          );
          continue;
        }
        needed.set(
          line.ingredientId,
          (needed.get(line.ingredientId) ?? 0) + converted,
        );
      }
    }

    const remainingStock = new Map<string, number>();
    for (const stock of stockEntries) {
      const referenceUnit = referenceUnitOf(stock.ingredientId);
      const converted = convertQuantity(
        stock.quantity,
        stock.unit,
        referenceUnit,
        equivalenceByIngredient.get(stock.ingredientId),
      );
      if (converted === null) {
        conflicts.push(
          `le stock de « ${nameByIngredient.get(stock.ingredientId)} » est en ${unitLabel(stock.unit)} alors que son unité est ${unitLabel(referenceUnit)}${hint(stock.unit, referenceUnit)}`,
        );
        continue;
      }
      remainingStock.set(stock.ingredientId, converted);
    }

    if (conflicts.length > 0) {
      const shown = [...new Set(conflicts)].slice(0, 3).join(' ; ');
      throw new BadRequestException(
        `Unités incompatibles : ${shown}. Corrige-les avant de générer la liste.`,
      );
    }

    // Semaine après semaine : le stock disponible pour une semaine est ce que
    // les semaines précédentes n'ont pas consommé.
    const itemsByWeek = neededByWeek.map((needed) => {
      const items: {
        ingredientId: string;
        quantityNeeded: number;
        quantityInStock: number;
        unit: Unit;
      }[] = [];
      for (const [ingredientId, quantity] of needed) {
        const quantityNeeded = roundQuantity(quantity);
        const quantityInStock = remainingStock.get(ingredientId) ?? 0;
        remainingStock.set(
          ingredientId,
          roundQuantity(Math.max(0, quantityInStock - quantityNeeded)),
        );
        if (quantityInStock < quantityNeeded) {
          items.push({
            ingredientId,
            quantityNeeded,
            quantityInStock,
            unit: referenceUnitOf(ingredientId),
          });
        }
      }
      return items;
    });

    try {
      return await this.prisma.$transaction(async (tx) => {
        // Délai d'attente des verrous borné dès le départ : une validation qui
        // tient la liste ne fait pas expirer la transaction sans réponse lisible.
        await limitLockWait(tx);

        // Même ordre de verrous que validate() et unvalidate() : la ligne de
        // chaque liste existante d'abord, puis seulement ses articles. Ce
        // n'est pas un verrou de stock : generate() ne fait que le lire.
        await this.claimListsForRegeneration(tx, userId, [
          ...(legacy ? [legacy.id] : []),
          ...plans.flatMap((plan) =>
            plan.existingId ? [plan.existingId] : [],
          ),
        ]);

        if (legacy) {
          await tx.shoppingItem.deleteMany({ where: { listId: legacy.id } });
          await tx.shoppingList.delete({ where: { id: legacy.id } });
        }
        const include = { items: { include: { ingredient: true } } };
        const lists: ShoppingListWithItems[] = [];
        for (const [index, plan] of plans.entries()) {
          const items = itemsByWeek[index];
          if (plan.existingId) {
            // Une liste (non validée) existe déjà pour exactement cette
            // semaine : on la remplace plutôt que d'en créer une seconde.
            await tx.shoppingItem.deleteMany({
              where: { listId: plan.existingId },
            });
            lists.push(
              await tx.shoppingList.update({
                where: { id: plan.existingId },
                data: { items: items.length ? { create: items } : undefined },
                include,
              }),
            );
          } else {
            lists.push(
              await tx.shoppingList.create({
                data: {
                  userId,
                  periodStart: plan.week.start,
                  periodEnd: plan.week.end,
                  items: items.length ? { create: items } : undefined,
                },
                include,
              }),
            );
          }
        }
        return lists;
      });
    } catch (error) {
      // Filet de sécurité : deux requêtes concurrentes ont pu passer toutes
      // les deux le pre-check de chevauchement ci-dessus avant qu'aucune
      // n'ait écrit ; la contrainte d'exclusion GiST bloque la seconde au
      // niveau base, on la traduit juste en message clair.
      if (
        error instanceof Error &&
        error.message.includes(NO_OVERLAP_CONSTRAINT)
      ) {
        throw new ConflictException(
          'Cette période chevauche une liste de courses existante',
        );
      }
      // Conflit ou interblocage détecté par la base, liste supprimée entre la
      // lecture et la transaction, verrou non obtenu à temps : réponse lisible.
      return rethrowStockWriteFailure(error);
    }
  }

  // Réclame les listes à remplacer, dans l'ordre croissant de leur identifiant
  // (deux régénérations qui en partagent plusieurs ne s'interbloquent pas).
  // L'écriture de `validated` à sa valeur actuelle ne change rien mais prend le
  // verrou de la ligne, comme le claim de validate() ; la condition `validated:
  // false` refuse une liste validée entre la lecture et ici.
  private async claimListsForRegeneration(
    tx: Prisma.TransactionClient,
    userId: string,
    listIds: string[],
  ) {
    for (const id of [...listIds].sort(compareIds)) {
      const claimed = await tx.shoppingList.updateMany({
        where: { id, userId, validated: false },
        data: { validated: false },
      });
      if (claimed.count > 0) {
        continue;
      }
      const current = await tx.shoppingList.findUnique({ where: { id } });
      if (current?.validated) {
        throw new ConflictException(ALREADY_VALIDATED_REGENERATE_MESSAGE);
      }
      // Liste supprimée entre la lecture et ici : rien n'est écrit, la
      // demande rejouée créera la liste.
      throw new ConflictException(CONCURRENT_OPERATION_MESSAGE);
    }
  }

  async updateItemChecked(
    userId: string,
    listId: string,
    itemId: string,
    dto: UpdateShoppingItemDto,
  ) {
    await this.ensureOwnedList(userId, listId);

    const item = await this.prisma.shoppingItem.findUnique({
      where: { id: itemId },
    });
    if (!item || item.listId !== listId) {
      throw new NotFoundException(
        'Article introuvable dans la liste de courses',
      );
    }

    return this.prisma.shoppingItem.update({
      where: { id: itemId },
      data: { checked: dto.checked },
    });
  }

  async validate(userId: string, id: string) {
    await this.ensureOwnedList(userId, id);

    await this.userWrites.run(userId, () =>
      this.prisma
        .$transaction(async (tx) => {
          await limitLockWait(tx);

          // Atomically claim the list: only one concurrent validate() call can
          // flip validated false -> true, since Postgres serializes concurrent
          // UPDATEs on the same row. A losing call sees count 0 and knows
          // another request already validated it, before any stock is touched.
          const claimed = await tx.shoppingList.updateMany({
            where: { id, validated: false },
            data: { validated: true },
          });
          if (claimed.count === 0) {
            throw new ConflictException(
              'Cette liste de courses est déjà validée',
            );
          }

          // Verrou de stock de l'utilisateur après celui de la liste (réclamée
          // ci-dessus) : un repas ou une modification de stock simultanés
          // attendent ici, puis lisent le stock à jour.
          await lockUserStock(tx, userId);

          // Lignes de stock touchées par identifiant d'ingrédient croissant :
          // même ordre que le calendrier, donc aucun interblocage possible.
          const items = (
            await tx.shoppingItem.findMany({
              where: { listId: id, checked: true },
            })
          ).sort((a, b) => compareIds(a.ingredientId, b.ingredientId));
          const equivalences = await this.equivalencesOf(tx, items);

          for (const item of items) {
            const purchasedQuantity = Math.max(
              0,
              item.quantityNeeded - item.quantityInStock,
            );
            await this.addToStock(
              tx,
              userId,
              item.ingredientId,
              purchasedQuantity,
              item.unit,
              equivalences.get(item.ingredientId),
            );
            // On enregistre la quantité exacte ajoutée au stock, pour pouvoir
            // l'annuler précisément si la liste est dévalidée plus tard (le
            // stock peut avoir changé depuis, ex: consommation via le calendrier).
            await tx.shoppingItem.update({
              where: { id: item.id },
              data: { purchasedQuantity },
            });
          }
        })
        .catch(rethrowStockWriteFailure),
    );

    return this.findOne(userId, id);
  }

  async unvalidate(userId: string, id: string) {
    await this.ensureOwnedList(userId, id);

    await this.userWrites.run(userId, () =>
      this.prisma
        .$transaction(async (tx) => {
          await limitLockWait(tx);

          // Même principe de claim atomique que validate(), en sens inverse.
          const claimed = await tx.shoppingList.updateMany({
            where: { id, validated: true },
            data: { validated: false },
          });
          if (claimed.count === 0) {
            throw new ConflictException(
              "Cette liste de courses n'est pas validée",
            );
          }

          // Même ordre qu'à la validation et qu'au calendrier (voir validate) :
          // liste, puis verrou de stock de l'utilisateur, puis lignes triées.
          await lockUserStock(tx, userId);

          const items = (
            await tx.shoppingItem.findMany({
              where: { listId: id, purchasedQuantity: { gt: 0 } },
            })
          ).sort((a, b) => compareIds(a.ingredientId, b.ingredientId));
          const equivalences = await this.equivalencesOf(tx, items);

          for (const item of items) {
            const stock = await tx.stock.findUnique({
              where: {
                userId_ingredientId: {
                  userId,
                  ingredientId: item.ingredientId,
                },
              },
            });
            if (stock) {
              const current = convertQuantity(
                stock.quantity,
                stock.unit,
                item.unit,
                equivalences.get(item.ingredientId),
              );
              if (current === null) {
                throw new ConflictException(
                  `Le stock de cet ingrédient est en ${unitLabel(stock.unit)}, incompatible avec ${unitLabel(item.unit)} : corrige-le avant de dévalider la liste`,
                );
              }
              const remaining = roundQuantity(current - item.purchasedQuantity);
              if (remaining > 0) {
                await tx.stock.update({
                  where: { id: stock.id },
                  data: { quantity: remaining, unit: item.unit },
                });
              } else {
                await tx.stock.delete({ where: { id: stock.id } });
              }
            }
            await tx.shoppingItem.update({
              where: { id: item.id },
              data: { purchasedQuantity: 0 },
            });
          }
        })
        .catch(rethrowStockWriteFailure),
    );

    return this.findOne(userId, id);
  }

  async remove(userId: string, id: string) {
    await this.ensureOwnedList(userId, id);
    await this.prisma.shoppingList.delete({ where: { id } });
  }

  // Équivalence poids/volume des ingrédients d'une liste (une seule requête).
  private async equivalencesOf(
    tx: Prisma.TransactionClient,
    items: { ingredientId: string }[],
  ) {
    const ingredients = await tx.ingredient.findMany({
      where: { id: { in: [...new Set(items.map((i) => i.ingredientId))] } },
    });
    return new Map(
      ingredients.map((ingredient) => [
        ingredient.id,
        ingredient.gramsPerTablespoon,
      ]),
    );
  }

  // Même unité que la ligne de stock : incrément atomique (deux validations
  // simultanées ne s'écrasent pas). Unité différente (donnée ancienne) : la
  // ligne est convertie puis normalisée dans l'unité de l'ingrédient.
  private async addToStock(
    tx: Prisma.TransactionClient,
    userId: string,
    ingredientId: string,
    quantity: number,
    unit: Unit,
    gramsPerTablespoon?: number | null,
  ) {
    const where = { userId_ingredientId: { userId, ingredientId } };
    const existing = await tx.stock.findUnique({ where });
    if (!existing || existing.unit === unit) {
      await tx.stock.upsert({
        where,
        create: { userId, ingredientId, quantity, unit },
        update: { quantity: { increment: quantity } },
      });
      return;
    }
    const current = convertQuantity(
      existing.quantity,
      existing.unit,
      unit,
      gramsPerTablespoon,
    );
    if (current === null) {
      throw new ConflictException(
        `Le stock de cet ingrédient est en ${unitLabel(existing.unit)}, incompatible avec ${unitLabel(unit)} : corrige-le avant de valider la liste`,
      );
    }
    await tx.stock.update({
      where: { id: existing.id },
      data: { quantity: roundQuantity(current + quantity), unit },
    });
  }

  private async ensureOwnedList(userId: string, id: string) {
    const list = await this.prisma.shoppingList.findUnique({ where: { id } });
    if (!list) {
      throw new NotFoundException('Liste de courses introuvable');
    }
    if (list.userId !== userId) {
      throw new ForbiddenException(ACCESS_DENIED_MESSAGE);
    }
    return list;
  }
}
