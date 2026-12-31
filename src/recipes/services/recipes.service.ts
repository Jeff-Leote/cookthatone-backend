import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Unit } from '@prisma/client';
import { IngredientsService } from '../../ingredients/services/ingredients.service';
import { PrismaService } from '../../prisma/services/prisma.service';
import {
  limitLockWait,
  rethrowStockWriteFailure,
} from '../../common/concurrency';
import { MAX_INGREDIENTS, MAX_INGREDIENTS_MESSAGE } from '../../common/limits';
import { ACCESS_DENIED_MESSAGE } from '../../common/messages';
import {
  areUnitsCompatible,
  incompatibleUnitMessage,
} from '../../common/units';
import { RedisService } from '../../redis/services/redis.service';
import { CreateRecipeDto } from '../dtos/create-recipe.dto';
import { UpdateRecipeDto } from '../dtos/update-recipe.dto';
import { RecipeIngredientDto } from '../dtos/recipe-ingredient.dto';
import { UpdateRecipeIngredientDto } from '../dtos/update-recipe-ingredient.dto';
import { ReplaceRecipeStepsDto } from '../dtos/replace-recipe-steps.dto';
import { FindRecipesQueryDto } from '../dtos/find-recipes-query.dto';

const UNIQUE_CONSTRAINT_VIOLATION = 'P2002';
const RECORD_NOT_FOUND = 'P2025';
const FOREIGN_KEY_CONSTRAINT_VIOLATION = 'P2003';
const RECIPE_LIST_CACHE_TTL_SECONDS = 30;
const DUPLICATE_INGREDIENT_MESSAGE = 'Cet ingrédient est déjà dans la recette';

function cachePrefix(userId: string): string {
  return `recipes:${userId}:`;
}

@Injectable()
export class RecipesService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly redis: RedisService,
    private readonly ingredients: IngredientsService,
  ) {}

  async findAll(userId: string, query: FindRecipesQueryDto) {
    const page = query.page ?? 1;
    const limit = query.limit ?? 20;
    const cacheKey = `${cachePrefix(userId)}${query.search ?? ''}:${page}:${limit}`;

    const cached =
      await this.redis.getJson<Prisma.RecipeGetPayload<object>[]>(cacheKey);
    if (cached) {
      return cached;
    }

    const recipes = await this.prisma.recipe.findMany({
      where: {
        userId,
        ...(query.search
          ? { title: { contains: query.search, mode: 'insensitive' } }
          : {}),
      },
      orderBy: { createdAt: 'desc' },
      skip: (page - 1) * limit,
      take: limit,
    });

    await this.redis.setJson(cacheKey, recipes, RECIPE_LIST_CACHE_TTL_SECONDS);
    return recipes;
  }

  async findOne(userId: string, id: string) {
    const recipe = await this.prisma.recipe.findUnique({
      where: { id },
      include: {
        recipeIngredients: { include: { ingredient: true } },
        steps: { orderBy: { stepOrder: 'asc' } },
      },
    });
    if (!recipe) {
      throw new NotFoundException('Recette introuvable');
    }
    if (recipe.userId !== userId) {
      throw new ForbiddenException(ACCESS_DENIED_MESSAGE);
    }
    return recipe;
  }

  async create(userId: string, dto: CreateRecipeDto) {
    const recipe = await this.createWithTx(this.prisma, userId, dto);
    await this.redis.deleteByPrefix(cachePrefix(userId));
    return recipe;
  }

  // Vide les listes en cache de l'utilisateur : à appeler par un module qui
  // écrit des recettes dans sa propre transaction, une fois celle-ci validée.
  invalidateListCache(userId: string) {
    return this.redis.deleteByPrefix(cachePrefix(userId));
  }

  // Création sans cache ni transaction propre : l'appelant fournit le client
  // (un client de transaction pour écrire d'autres tables avec la recette) et
  // vide le cache une fois la transaction validée.
  async createWithTx(
    tx: Prisma.TransactionClient,
    userId: string,
    dto: CreateRecipeDto,
  ) {
    await this.assertIngredientUnits(tx, userId, dto.ingredients ?? []);
    try {
      return await this.insertRecipe(tx, userId, dto);
    } catch (error) {
      throw this.translateMissingIngredient(error);
    }
  }

  // Un ingrédient supprimé entre le contrôle d'appartenance et l'écriture
  // lève P2003 : même réponse qu'un ingrédient inconnu, plutôt qu'un 500.
  private translateMissingIngredient(error: unknown): unknown {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === FOREIGN_KEY_CONSTRAINT_VIOLATION
    ) {
      return new NotFoundException('Ingrédient introuvable');
    }
    return error;
  }

  private insertRecipe(
    tx: Prisma.TransactionClient,
    userId: string,
    dto: CreateRecipeDto,
  ) {
    return tx.recipe.create({
      data: {
        userId,
        title: dto.title,
        description: dto.description,
        prepTimeMin: dto.prepTimeMin,
        cookTimeMin: dto.cookTimeMin,
        servings: dto.servings,
        sourceUrl: dto.sourceUrl,
        recipeIngredients: dto.ingredients?.length
          ? {
              create: dto.ingredients.map((ingredient) => ({
                ingredientId: ingredient.ingredientId,
                quantity: ingredient.quantity,
                unit: ingredient.unit,
              })),
            }
          : undefined,
        steps: dto.steps?.length
          ? {
              create: dto.steps.map((step) => ({
                stepOrder: step.stepOrder,
                instruction: step.instruction,
              })),
            }
          : undefined,
      },
      include: {
        recipeIngredients: { include: { ingredient: true } },
        steps: { orderBy: { stepOrder: 'asc' } },
      },
    });
  }

  async update(userId: string, id: string, dto: UpdateRecipeDto) {
    await this.ensureOwnedRecipe(userId, id);
    const recipe = await this.prisma.recipe.update({
      where: { id },
      data: dto,
    });
    await this.redis.deleteByPrefix(cachePrefix(userId));
    return recipe;
  }

  async remove(userId: string, id: string) {
    await this.ensureOwnedRecipe(userId, id);
    await this.prisma.recipe.delete({ where: { id } });
    await this.redis.deleteByPrefix(cachePrefix(userId));
  }

  // Ordre des refus : recette (404/403), ingrédient (404/403), unité (400), puis,
  // dans la transaction, doublon (409) avant plafond (400), enfin l'écriture. Le
  // doublon passe avant le plafond pour garder la réponse d'avant le plafond
  // (409) sur une recette pleine : le plafond ne vise que les nouvelles lignes.
  async addIngredient(
    userId: string,
    recipeId: string,
    dto: RecipeIngredientDto,
  ) {
    await this.ensureOwnedRecipe(userId, recipeId);
    await this.assertIngredientUnits(this.prisma, userId, [dto]);

    try {
      return await this.prisma.$transaction(async (tx) => {
        await limitLockWait(tx);
        // Première écriture de la transaction : elle prend le verrou de la ligne
        // de la recette jusqu'à la fin. Deux ajouts simultanés passent l'un
        // après l'autre et le second compte après le premier (sans cela, deux
        // ajouts à 99 lignes donneraient 101 lignes).
        await tx.recipe.update({
          where: { id: recipeId },
          data: { updatedAt: new Date() },
        });
        await this.assertRoomForIngredient(tx, recipeId, dto.ingredientId);
        return tx.recipeIngredient.create({
          data: {
            recipeId,
            ingredientId: dto.ingredientId,
            quantity: dto.quantity,
            unit: dto.unit,
          },
          include: { ingredient: true },
        });
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === UNIQUE_CONSTRAINT_VIOLATION
      ) {
        throw new ConflictException(DUPLICATE_INGREDIENT_MESSAGE);
      }
      const missing = this.translateMissingIngredient(error);
      if (missing !== error) {
        throw missing;
      }
      // Verrou non obtenu à temps (503), conflit de concurrence (409) ; toute
      // autre erreur, dont les refus ci-dessus, est relancée telle quelle.
      return rethrowStockWriteFailure(error);
    }
  }

  // Refuse la ligne qui ferait dépasser le plafond. Une recette déjà au-dessus
  // (créée avant le plafond) n'accepte plus d'ajout mais reste modifiable.
  // À appeler une fois le verrou de la recette pris.
  private async assertRoomForIngredient(
    tx: Prisma.TransactionClient,
    recipeId: string,
    ingredientId: string,
  ) {
    const count = await tx.recipeIngredient.count({ where: { recipeId } });
    if (count < MAX_INGREDIENTS) return;
    const existing = await tx.recipeIngredient.findUnique({
      where: { recipeId_ingredientId: { recipeId, ingredientId } },
    });
    if (existing) {
      throw new ConflictException(DUPLICATE_INGREDIENT_MESSAGE);
    }
    throw new BadRequestException(MAX_INGREDIENTS_MESSAGE);
  }

  // Modifie la quantité et/ou l'unité d'une ligne existante, avec le même
  // contrôle d'unité que l'ajout : une unité sans équivalent est refusée et la
  // ligne reste intacte.
  async updateIngredient(
    userId: string,
    recipeId: string,
    ingredientId: string,
    dto: UpdateRecipeIngredientDto,
  ) {
    await this.ensureOwnedRecipe(userId, recipeId);
    const where = { recipeId_ingredientId: { recipeId, ingredientId } };
    const line = await this.prisma.recipeIngredient.findUnique({ where });
    if (!line) {
      throw new NotFoundException("Cet ingrédient n'est pas dans la recette");
    }

    const unit = dto.unit ?? line.unit;
    await this.assertIngredientUnits(this.prisma, userId, [
      { ingredientId, unit },
    ]);

    return this.prisma.recipeIngredient.update({
      where,
      data: { quantity: dto.quantity ?? line.quantity, unit },
      include: { ingredient: true },
    });
  }

  async removeIngredient(
    userId: string,
    recipeId: string,
    ingredientId: string,
  ) {
    await this.ensureOwnedRecipe(userId, recipeId);

    try {
      await this.prisma.recipeIngredient.delete({
        where: { recipeId_ingredientId: { recipeId, ingredientId } },
      });
    } catch (error) {
      if (
        error instanceof Prisma.PrismaClientKnownRequestError &&
        error.code === RECORD_NOT_FOUND
      ) {
        throw new NotFoundException("Cet ingrédient n'est pas dans la recette");
      }
      throw error;
    }
  }

  async replaceSteps(
    userId: string,
    recipeId: string,
    dto: ReplaceRecipeStepsDto,
  ) {
    await this.ensureOwnedRecipe(userId, recipeId);

    await this.prisma.$transaction([
      this.prisma.recipeStep.deleteMany({ where: { recipeId } }),
      this.prisma.recipeStep.createMany({
        data: dto.steps.map((step) => ({
          recipeId,
          stepOrder: step.stepOrder,
          instruction: step.instruction,
        })),
      }),
    ]);

    return this.prisma.recipeStep.findMany({
      where: { recipeId },
      orderBy: { stepOrder: 'asc' },
    });
  }

  // Chaque ingrédient appartient à l'utilisateur (404 s'il est inconnu, 403 s'il
  // est à un autre, avant tout autre contrôle) et la ligne de recette est dans
  // une unité compatible avec l'unité (définitive) de l'ingrédient : sinon les
  // quantités de la recette et du stock ne seraient pas comparables.
  private async assertIngredientUnits(
    client: Prisma.TransactionClient,
    userId: string,
    lines: { ingredientId: string; unit: Unit }[],
  ) {
    if (lines.length === 0) return;
    const byId = await this.ingredients.ensureOwnedIngredients(
      userId,
      lines.map((line) => line.ingredientId),
      client,
    );
    const seen = new Set<string>();
    for (const line of lines) {
      const ingredient = byId.get(line.ingredientId);
      if (!ingredient) {
        // Ne peut pas arriver : le contrôle ci-dessus a refusé tout absent.
        throw new NotFoundException('Ingrédient introuvable');
      }
      // Une ligne par ingrédient (contrainte unique en base) : sans ce contrôle,
      // un doublon finirait en erreur 500.
      if (seen.has(line.ingredientId)) {
        throw new BadRequestException(
          `« ${ingredient.name} » apparaît plusieurs fois dans la recette : regroupe les quantités sur une seule ligne`,
        );
      }
      seen.add(line.ingredientId);
      if (
        !areUnitsCompatible(
          line.unit,
          ingredient.defaultUnit,
          ingredient.gramsPerTablespoon,
        )
      ) {
        throw new BadRequestException(
          incompatibleUnitMessage(
            line.unit,
            ingredient.name,
            ingredient.defaultUnit,
          ),
        );
      }
    }
  }

  // Publique : les autres modules (calendrier) qui reçoivent un identifiant de
  // recette passent par ce contrôle plutôt que de lire la table des recettes.
  async ensureOwnedRecipe(userId: string, id: string) {
    const recipe = await this.prisma.recipe.findUnique({ where: { id } });
    if (!recipe) {
      throw new NotFoundException('Recette introuvable');
    }
    if (recipe.userId !== userId) {
      throw new ForbiddenException(ACCESS_DENIED_MESSAGE);
    }
    return recipe;
  }
}
