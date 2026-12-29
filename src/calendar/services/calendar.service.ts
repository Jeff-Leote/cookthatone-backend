import {
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Ingredient, Prisma, Unit } from '@prisma/client';
import { PrismaService } from '../../prisma/services/prisma.service';
import {
  compareIds,
  limitLockWait,
  lockUserStock,
  rethrowStockWriteFailure,
} from '../../common/concurrency';
import { UserWriteQueue } from '../../common/user-write-queue';
import { ACCESS_DENIED_MESSAGE } from '../../common/messages';
import { convertQuantity, roundQuantity, unitLabel } from '../../common/units';
import { EmailService, StockDeficit } from '../../email/services/email.service';
import { RecipesService } from '../../recipes/services/recipes.service';
import { CreateCalendarEntryDto } from '../dtos/create-calendar-entry.dto';
import { MoveCalendarEntryDto } from '../dtos/move-calendar-entry.dto';
import { ValidateCalendarEntryDto } from '../dtos/validate-calendar-entry.dto';

const UNIQUE_CONSTRAINT_VIOLATION = 'P2002';
const RECORD_NOT_FOUND = 'P2025';
const MS_PER_DAY = 24 * 60 * 60 * 1000;

type RecipeLine = Prisma.RecipeIngredientGetPayload<{
  include: { ingredient: true };
}>;

// Le frontend affiche le titre de la recette planifiée (et de la recette
// réellement cuisinée si elle diffère) sans requête supplémentaire : on ne
// renvoie que ces deux champs, pas la recette entière.
const CALENDAR_RECIPE_SELECT = { id: true, title: true } as const;
const CALENDAR_ENTRY_INCLUDE = {
  recipe: { select: CALENDAR_RECIPE_SELECT },
  actualRecipe: { select: CALENDAR_RECIPE_SELECT },
} satisfies Prisma.CalendarEntryInclude;

// Repas supprimé entre le contrôle d'appartenance et le verrou de l'entrée :
// la base ne trouve plus la ligne à écrire, la réponse est un 404 propre.
function rethrowEntryNotFound(error: unknown): never {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === RECORD_NOT_FOUND
  ) {
    throw new NotFoundException('Repas introuvable dans le calendrier');
  }
  throw error;
}

function startOfWeek(date: Date): Date {
  const start = new Date(date);
  const day = start.getDay();
  const diffToMonday = day === 0 ? -6 : 1 - day;
  start.setDate(start.getDate() + diffToMonday);
  start.setHours(0, 0, 0, 0);
  return start;
}

@Injectable()
export class CalendarService {
  private readonly logger = new Logger(CalendarService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly emailService: EmailService,
    private readonly recipesService: RecipesService,
    private readonly userWrites: UserWriteQueue,
  ) {}

  findWeek(userId: string, date?: Date) {
    const start = startOfWeek(date ?? new Date());
    const end = new Date(start.getTime() + 6 * MS_PER_DAY);

    return this.prisma.calendarEntry.findMany({
      where: { userId, plannedDate: { gte: start, lte: end } },
      orderBy: { plannedDate: 'asc' },
      include: CALENDAR_ENTRY_INCLUDE,
    });
  }

  findRange(userId: string, from: Date, to: Date) {
    return this.prisma.calendarEntry.findMany({
      where: { userId, plannedDate: { gte: from, lte: to } },
      orderBy: { plannedDate: 'asc' },
      include: CALENDAR_ENTRY_INCLUDE,
    });
  }

  async create(userId: string, dto: CreateCalendarEntryDto) {
    await this.recipesService.ensureOwnedRecipe(userId, dto.recipeId);

    try {
      return await this.prisma.calendarEntry.create({
        data: {
          userId,
          recipeId: dto.recipeId,
          plannedDate: dto.plannedDate,
          mealSlot: dto.mealSlot,
          servings: dto.servings,
        },
        include: CALENDAR_ENTRY_INCLUDE,
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === UNIQUE_CONSTRAINT_VIOLATION
      ) {
        throw new ConflictException('Ce créneau est déjà occupé');
      }
      throw error;
    }
  }

  async move(userId: string, id: string, dto: MoveCalendarEntryDto) {
    await this.ensureOwnedEntry(userId, id);

    try {
      return await this.prisma.calendarEntry.update({
        where: { id },
        data: { plannedDate: dto.plannedDate, mealSlot: dto.mealSlot },
        include: CALENDAR_ENTRY_INCLUDE,
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === UNIQUE_CONSTRAINT_VIOLATION
      ) {
        throw new ConflictException('Ce créneau est déjà occupé');
      }
      throw error;
    }
  }

  async validate(userId: string, id: string, dto: ValidateCalendarEntryDto) {
    const entry = await this.ensureOwnedEntry(userId, id);
    const willBeDone = dto.done;
    const actualRecipeId = willBeDone
      ? (dto.actualRecipeId ?? entry.recipeId)
      : null;

    // Avant toute écriture (et donc avant tout mouvement de stock) : la recette
    // cuisinée doit appartenir à l'utilisateur, comme pour les routes de recettes.
    if (actualRecipeId) {
      await this.recipesService.ensureOwnedRecipe(userId, actualRecipeId);
    }

    // Contrôles d'appartenance faits : la file par utilisateur ne retient que
    // des demandes autorisées, et la transaction ne s'ouvre (et ne prend une
    // connexion) qu'à son tour.
    const { updated, deficits } = await this.userWrites.run(userId, () =>
      this.prisma
        .$transaction(async (tx) => {
          // Délai d'attente des verrous borné dès le départ (voir `limitLockWait`).
          await limitLockWait(tx);

          // L'écriture de l'entrée vient en premier : elle prend le verrou de
          // ligne, donc une seconde demande sur le même repas attend la fin de
          // celle-ci, puis relit des consommations déjà validées (un seul
          // restitue, un seul consomme). Le résultat est celui de deux demandes
          // successives.
          const updated = await tx.calendarEntry
            .update({
              where: { id, userId },
              data: {
                done: willBeDone,
                actualRecipeId,
                validatedAt: willBeDone ? new Date() : null,
              },
              include: CALENDAR_ENTRY_INCLUDE,
            })
            .catch(rethrowEntryNotFound);

          // Deuxième verrou, toujours après celui de l'entrée : un autre repas,
          // une liste de courses ou une modification manuelle du même
          // utilisateur attend ici au lieu de lire un stock sur le point de
          // changer.
          await lockUserStock(tx, userId);

          const deficits = await this.moveStock(
            tx,
            userId,
            id,
            actualRecipeId,
            entry.servings,
          );

          return { updated, deficits };
        })
        .catch(rethrowStockWriteFailure),
    );

    if (deficits.length > 0) {
      const user = await this.prisma.user.findUnique({
        where: { id: userId },
      });
      if (user) {
        void this.emailService.sendInsufficientStockEmail(
          user.email,
          user.pseudo,
          updated.actualRecipe?.title ?? updated.recipe.title,
          deficits,
        );
      }
    }

    return updated;
  }

  // Annule la consommation précédente de ce repas (si déjà validé) puis, pour
  // une validation, consomme le stock pour la recette cuisinée : on repart
  // d'une base propre, que ce soit pour dévalider ou pour re-valider avec une
  // recette différente. À n'appeler qu'une fois le verrou de l'entrée pris
  // (voir `validate`), sinon deux appels simultanés liraient les mêmes
  // consommations et restitueraient deux fois, puis celui de stock de
  // l'utilisateur (`lockUserStock`), sinon un autre repas ou une autre liste
  // lirait un stock sur le point de changer.
  //
  // Les lignes de stock sont parcourues par identifiant d'ingrédient croissant,
  // restitution et consommation d'un même ingrédient ensemble : deux
  // transactions qui partagent des ingrédients les verrouillent donc toujours
  // dans le même ordre et ne peuvent pas s'interbloquer.
  private async moveStock(
    tx: Prisma.TransactionClient,
    userId: string,
    calendarEntryId: string,
    recipeId: string | null,
    servings: number,
  ): Promise<StockDeficit[]> {
    // Le stock peut avoir changé depuis (autre repas cuisiné dans
    // l'intervalle), donc on ne recalcule rien : on annule précisément le
    // mouvement précédent.
    const previous = await tx.calendarEntryConsumption.findMany({
      where: { calendarEntryId },
      include: { ingredient: true },
    });
    await tx.calendarEntryConsumption.deleteMany({
      where: { calendarEntryId },
    });

    const { lines, ratio } = recipeId
      ? await this.loadRecipeLines(tx, recipeId, servings)
      : { lines: [], ratio: 1 };

    const ingredientIds = [
      ...new Set([
        ...previous.map((consumption) => consumption.ingredientId),
        ...lines.map((line) => line.ingredientId),
      ]),
    ].sort(compareIds);

    const deficits: StockDeficit[] = [];
    for (const ingredientId of ingredientIds) {
      for (const consumption of previous) {
        if (consumption.ingredientId === ingredientId) {
          await this.restoreOne(tx, userId, consumption);
        }
      }
      for (const line of lines) {
        if (line.ingredientId === ingredientId) {
          const deficit = await this.consumeLine(
            tx,
            userId,
            calendarEntryId,
            line,
            ratio,
          );
          if (deficit) {
            deficits.push(deficit);
          }
        }
      }
    }
    return deficits;
  }

  // Rend au stock ce que le repas avait consommé. L'unité par défaut de
  // l'ingrédient a pu changer depuis (le stock est alors converti, pas
  // l'historique) : la quantité est donc toujours convertie de l'unité de la
  // consommation vers celle du stock, comme `consumeLine` le fait dans l'autre
  // sens. Sans ligne de stock, on la recrée dans l'unité actuelle de l'ingrédient.
  //
  // L'historique est déjà effacé quand on arrive ici : un abandon perd donc la
  // quantité. Il n'a lieu que si une ligne de stock existe dans une unité sans
  // équivalent, ou si le résultat n'est pas une quantité exploitable (nulle
  // après arrondi, infinie) ; dans tous ces cas, un avertissement est journalisé
  // et rien n'est écrit. Sans ligne de stock et sans équivalent dans l'unité
  // actuelle de l'ingrédient, la ligne est recréée dans l'unité de la
  // consommation : rien n'est perdu.
  private async restoreOne(
    tx: Prisma.TransactionClient,
    userId: string,
    consumption: {
      ingredientId: string;
      quantity: number;
      unit: Unit;
      ingredient: Ingredient;
    },
  ) {
    const { ingredient } = consumption;
    const stock = await tx.stock.findUnique({
      where: {
        userId_ingredientId: { userId, ingredientId: consumption.ingredientId },
      },
    });
    let targetUnit = stock?.unit ?? ingredient.defaultUnit;
    let restored = convertQuantity(
      consumption.quantity,
      consumption.unit,
      targetUnit,
      ingredient.gramsPerTablespoon,
    );
    if (restored === null) {
      // Comme à la consommation : jamais d'erreur serveur, et pas de quantité
      // sans rapport ajoutée à une ligne de stock existante.
      this.logger.warn(
        `Unités incompatibles pour « ${ingredient.name} » : ${unitLabel(consumption.unit)} consommé, ${unitLabel(targetUnit)} ${stock ? 'en stock' : "par défaut pour l'ingrédient"}`,
      );
      if (stock) {
        return;
      }
      targetUnit = consumption.unit;
      restored = consumption.quantity;
    }
    if (!Number.isFinite(restored) || restored <= 0) {
      this.logger.warn(
        `Quantité à restituer inexploitable pour « ${ingredient.name} » : rien n'est rendu au stock`,
      );
      return;
    }

    if (stock) {
      await tx.stock.update({
        where: { id: stock.id },
        data: { quantity: roundQuantity(stock.quantity + restored) },
      });
      return;
    }
    await tx.stock.create({
      data: {
        userId,
        ingredientId: consumption.ingredientId,
        quantity: restored,
        unit: targetUnit,
      },
    });
  }

  private async loadRecipeLines(
    tx: Prisma.TransactionClient,
    recipeId: string,
    servings: number,
  ) {
    const recipe = await tx.recipe.findUnique({
      where: { id: recipeId },
      select: { servings: true },
    });
    const lines = await tx.recipeIngredient.findMany({
      where: { recipeId },
      include: { ingredient: true },
    });
    // Les quantités de la recette sont définies pour son nombre de portions
    // de base ; on les met à l'échelle du nombre de portions confirmé pour
    // ce repas.
    return { lines, ratio: servings / (recipe?.servings ?? 1) };
  }

  // Consomme le stock disponible pour un ingrédient de la recette, sans
  // jamais le faire passer sous zéro. Le manque éventuel est retourné pour
  // notifier l'utilisateur (e-mail), la validation n'est jamais bloquée.
  private async consumeLine(
    tx: Prisma.TransactionClient,
    userId: string,
    calendarEntryId: string,
    recipeIngredient: RecipeLine,
    ratio: number,
  ): Promise<StockDeficit | null> {
    const stock = await tx.stock.findUnique({
      where: {
        userId_ingredientId: {
          userId,
          ingredientId: recipeIngredient.ingredientId,
        },
      },
    });

    // Le stock est la référence : le besoin est converti dans son unité.
    // Sans stock, rien à consommer et le manque garde l'unité de la recette.
    let neededQuantity = recipeIngredient.quantity * ratio;
    let unit = recipeIngredient.unit;
    if (stock) {
      const converted = convertQuantity(
        neededQuantity,
        recipeIngredient.unit,
        stock.unit,
        recipeIngredient.ingredient.gramsPerTablespoon,
      );
      if (converted === null) {
        // La validation d'un repas n'est jamais bloquée : on laisse le stock
        // intact plutôt que de retirer des quantités sans rapport.
        this.logger.warn(
          `Unités incompatibles pour « ${recipeIngredient.ingredient.name} » : ${unitLabel(recipeIngredient.unit)} dans la recette, ${unitLabel(stock.unit)} en stock`,
        );
        return null;
      }
      neededQuantity = converted;
      unit = stock.unit;
    }
    const available = stock?.quantity ?? 0;
    const consumed = Math.min(available, neededQuantity);
    const missing = roundQuantity(neededQuantity - consumed);

    if (consumed > 0 && stock) {
      const remaining = available - consumed;
      if (remaining > 0) {
        await tx.stock.update({
          where: { id: stock.id },
          data: { quantity: remaining },
        });
      } else {
        await tx.stock.delete({ where: { id: stock.id } });
      }
      await tx.calendarEntryConsumption.upsert({
        where: {
          calendarEntryId_ingredientId: {
            calendarEntryId,
            ingredientId: recipeIngredient.ingredientId,
          },
        },
        create: {
          calendarEntryId,
          ingredientId: recipeIngredient.ingredientId,
          quantity: consumed,
          unit,
        },
        update: { quantity: consumed },
      });
    }

    return missing > 0
      ? {
          ingredientName: recipeIngredient.ingredient.name,
          missing,
          unit,
        }
      : null;
  }

  async remove(userId: string, id: string) {
    const entry = await this.ensureOwnedEntry(userId, id);

    if (!entry.done) {
      // Chemin simple : un repas non validé n'a aucune consommation, donc ni
      // verrou de stock ni file. La condition sur `done` est évaluée par la
      // base une fois le verrou de ligne obtenu : si une validation simultanée
      // vient de s'enregistrer, rien n'est supprimé et on passe par le chemin
      // complet, qui rend le stock (sinon il resterait débité sans consommation).
      // Pas de `limitLockWait` voulu ici : l'attente est bornée par la
      // transaction de la validation en cours.
      const { count } = await this.prisma.calendarEntry.deleteMany({
        where: { id, userId, done: false },
      });
      if (count > 0) {
        return;
      }
    }

    // Chemin complet : mêmes garanties que `validate` (verrou de l'entrée, puis
    // verrou de stock, lignes de stock dans l'ordre des ingrédients).
    await this.userWrites.run(userId, () =>
      this.prisma
        .$transaction(async (tx) => {
          await limitLockWait(tx);

          // Écriture qui prend le verrou de ligne en premier, comme `validate` :
          // les consommations lues ensuite sont celles d'un repas que plus
          // personne ne modifie. Elle équivaut à une dévalidation ; l'entrée est
          // supprimée dans la même transaction, donc rien de ce qu'elle écrit ne
          // survit.
          await tx.calendarEntry
            .update({
              where: { id, userId },
              data: { done: false, actualRecipeId: null, validatedAt: null },
            })
            .catch(rethrowEntryNotFound);

          await lockUserStock(tx, userId);

          // Sans recette à consommer : on ne fait que rendre au stock ce que le
          // repas avait retiré, puis effacer l'historique.
          await this.moveStock(tx, userId, id, null, entry.servings);

          // Le stock est rendu avant la disparition du repas : sinon la
          // suppression en cascade des consommations perdrait ce qu'il faut rendre.
          await tx.calendarEntry.delete({ where: { id, userId } });
        })
        .catch(rethrowStockWriteFailure),
    );
  }

  private async ensureOwnedEntry(userId: string, id: string) {
    const entry = await this.prisma.calendarEntry.findUnique({
      where: { id },
    });
    if (!entry) {
      throw new NotFoundException('Repas introuvable dans le calendrier');
    }
    if (entry.userId !== userId) {
      throw new ForbiddenException(ACCESS_DENIED_MESSAGE);
    }
    return entry;
  }
}
