import { Test, TestingModule } from '@nestjs/testing';
import {
  ConflictException,
  ForbiddenException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { MealSlot, Prisma, Unit } from '@prisma/client';
import { PrismaService } from '../../prisma/services/prisma.service';
import { UserWriteQueue } from '../../common/user-write-queue';
import { EmailService } from '../../email/services/email.service';
import { RecipesService } from '../../recipes/services/recipes.service';
import {
  ACCESS_DENIED_MESSAGE,
  CONCURRENT_OPERATION_MESSAGE,
  STOCK_BUSY_MESSAGE,
} from '../../common/messages';
import {
  StockBusyException,
  StockQueueFullException,
} from '../../common/stock-busy.exception';
import { CalendarService } from './calendar.service';

describe('CalendarService', () => {
  let service: CalendarService;
  let queue: UserWriteQueue;
  let emailService: { sendInsufficientStockEmail: jest.Mock };
  let recipesService: { ensureOwnedRecipe: jest.Mock };
  let prisma: {
    calendarEntry: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
      deleteMany: jest.Mock;
    };
    calendarEntryConsumption: {
      findMany: jest.Mock;
      deleteMany: jest.Mock;
      upsert: jest.Mock;
    };
    recipe: { findUnique: jest.Mock };
    recipeIngredient: { findMany: jest.Mock };
    stock: {
      findUnique: jest.Mock;
      update: jest.Mock;
      create: jest.Mock;
      delete: jest.Mock;
    };
    user: { findUnique: jest.Mock };
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };

  const ownedEntry = {
    id: 'entry-1',
    userId: 'user-1',
    recipeId: 'recipe-1',
    plannedDate: new Date('2026-07-06'),
    mealSlot: MealSlot.MIDI,
    servings: 2,
    done: false,
    actualRecipeId: null,
  };

  // Ingrédient joint aux consommations lues (équivalence et unité actuelle).
  const flour = {
    id: 'ingredient-1',
    name: 'Farine',
    defaultUnit: Unit.G,
    gramsPerTablespoon: null,
  };

  beforeEach(async () => {
    prisma = {
      calendarEntry: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
        deleteMany: jest.fn().mockResolvedValue({ count: 1 }),
      },
      calendarEntryConsumption: {
        findMany: jest.fn().mockResolvedValue([]),
        deleteMany: jest.fn().mockResolvedValue({ count: 0 }),
        upsert: jest.fn().mockResolvedValue({}),
      },
      recipe: { findUnique: jest.fn().mockResolvedValue({ servings: 2 }) },
      recipeIngredient: { findMany: jest.fn().mockResolvedValue([]) },
      stock: {
        findUnique: jest.fn().mockResolvedValue(null),
        update: jest.fn().mockResolvedValue({}),
        create: jest.fn().mockResolvedValue({}),
        delete: jest.fn().mockResolvedValue({}),
      },
      user: { findUnique: jest.fn().mockResolvedValue(null) },
      // Verrou de stock de l'utilisateur (`lockUserStock`).
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(),
    };
    // Interactive transaction mock: runs the callback with the same mocked
    // client, mirroring how a real Prisma transaction hands the callback a
    // tx client with the same model API.
    prisma.$transaction.mockImplementation(
      (callback: (tx: typeof prisma) => Promise<unknown>) => callback(prisma),
    );

    emailService = { sendInsufficientStockEmail: jest.fn() };
    recipesService = { ensureOwnedRecipe: jest.fn().mockResolvedValue({}) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        CalendarService,
        { provide: PrismaService, useValue: prisma },
        UserWriteQueue,
        { provide: EmailService, useValue: emailService },
        { provide: RecipesService, useValue: recipesService },
      ],
    }).compile();

    service = module.get<CalendarService>(CalendarService);
    queue = module.get<UserWriteQueue>(UserWriteQueue);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // T11: create() créneau libre -> entrée créée
  it('creates an entry when the slot is free', async () => {
    prisma.calendarEntry.create.mockResolvedValue(ownedEntry);

    const result = await service.create('user-1', {
      recipeId: 'recipe-1',
      plannedDate: ownedEntry.plannedDate,
      mealSlot: MealSlot.MIDI,
      servings: 2,
    });

    expect(result).toEqual(ownedEntry);
  });

  // T12: create() créneau déjà occupe -> ConflictException (409)
  it('throws ConflictException when the slot is already taken', async () => {
    prisma.calendarEntry.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '7.8.0',
      }),
    );

    await expect(
      service.create('user-1', {
        recipeId: 'recipe-1',
        plannedDate: ownedEntry.plannedDate,
        mealSlot: MealSlot.MIDI,
        servings: 2,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  // T13: validate() done=true, même recette -> actualRecipeId = recipeId
  it('sets actualRecipeId to the planned recipe when validating without a replacement', async () => {
    prisma.calendarEntry.findUnique.mockResolvedValue(ownedEntry);
    prisma.calendarEntry.update.mockImplementation(
      (args: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...ownedEntry,
          ...args.data,
          recipe: { title: 'Recette' },
          actualRecipe: null,
        }),
    );

    const result = await service.validate('user-1', 'entry-1', { done: true });

    expect(result.actualRecipeId).toBe('recipe-1');
    expect(result.done).toBe(true);
  });

  // T14: validate() done=true, autre recette -> actualRecipeId = id remplacement
  it('sets actualRecipeId to the replacement recipe when provided', async () => {
    prisma.calendarEntry.findUnique.mockResolvedValue(ownedEntry);
    prisma.calendarEntry.update.mockImplementation(
      (args: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...ownedEntry,
          ...args.data,
          recipe: { title: 'Recette' },
          actualRecipe: { title: 'Recette de remplacement' },
        }),
    );

    const result = await service.validate('user-1', 'entry-1', {
      done: true,
      actualRecipeId: 'recipe-2',
    });

    expect(result.actualRecipeId).toBe('recipe-2');
  });

  it('clears actualRecipeId and validatedAt when un-validating', async () => {
    prisma.calendarEntry.findUnique.mockResolvedValue({
      ...ownedEntry,
      done: true,
      actualRecipeId: 'recipe-1',
    });
    prisma.calendarEntry.update.mockImplementation(
      (args: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...ownedEntry,
          ...args.data,
          recipe: { title: 'Recette' },
          actualRecipe: null,
        }),
    );

    const result = await service.validate('user-1', 'entry-1', { done: false });

    expect(result.done).toBe(false);
    expect(result.actualRecipeId).toBeNull();
    expect(result.validatedAt).toBeNull();
  });

  // validate() consomme le stock disponible pour la recette validée
  it('consumes stock for the recipe ingredients when validating', async () => {
    prisma.calendarEntry.findUnique.mockResolvedValue(ownedEntry);
    prisma.calendarEntry.update.mockImplementation(
      (args: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...ownedEntry,
          ...args.data,
          recipe: { title: 'Recette' },
          actualRecipe: null,
        }),
    );
    prisma.recipeIngredient.findMany.mockResolvedValue([
      {
        ingredientId: 'ingredient-1',
        quantity: 200,
        unit: Unit.G,
        ingredient: { name: 'Farine' },
      },
    ]);
    prisma.stock.findUnique.mockResolvedValue({
      id: 'stock-1',
      userId: 'user-1',
      ingredientId: 'ingredient-1',
      quantity: 500,
      unit: Unit.G,
    });

    await service.validate('user-1', 'entry-1', { done: true });

    expect(prisma.stock.update).toHaveBeenCalledWith({
      where: { id: 'stock-1' },
      data: { quantity: 300 },
    });
    expect(prisma.calendarEntryConsumption.upsert).toHaveBeenCalledWith({
      where: {
        calendarEntryId_ingredientId: {
          calendarEntryId: 'entry-1',
          ingredientId: 'ingredient-1',
        },
      },
      create: {
        calendarEntryId: 'entry-1',
        ingredientId: 'ingredient-1',
        quantity: 200,
        unit: Unit.G,
      },
      update: { quantity: 200 },
    });
    expect(emailService.sendInsufficientStockEmail).not.toHaveBeenCalled();
  });

  // L'unité du stock est la référence : le besoin de la recette y est converti.
  it('consumes the recipe quantity converted into the stock unit', async () => {
    prisma.calendarEntry.findUnique.mockResolvedValue(ownedEntry);
    prisma.calendarEntry.update.mockImplementation(
      (args: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...ownedEntry,
          ...args.data,
          recipe: { title: 'Recette' },
          actualRecipe: null,
        }),
    );
    prisma.recipeIngredient.findMany.mockResolvedValue([
      {
        ingredientId: 'ingredient-1',
        quantity: 200,
        unit: Unit.G,
        ingredient: { name: 'Farine' },
      },
    ]);
    prisma.stock.findUnique.mockResolvedValue({
      id: 'stock-1',
      userId: 'user-1',
      ingredientId: 'ingredient-1',
      quantity: 1,
      unit: Unit.KG,
    });

    await service.validate('user-1', 'entry-1', { done: true });

    expect(prisma.stock.update).toHaveBeenCalledWith({
      where: { id: 'stock-1' },
      data: { quantity: 0.8 },
    });
    const [args] = prisma.calendarEntryConsumption.upsert.mock.calls[0] as [
      { create: { quantity: number; unit: Unit } },
    ];
    expect(args.create).toMatchObject({ quantity: 0.2, unit: Unit.KG });
    expect(emailService.sendInsufficientStockEmail).not.toHaveBeenCalled();
  });

  it('leaves the stock untouched when the units have no equivalent', async () => {
    prisma.calendarEntry.findUnique.mockResolvedValue(ownedEntry);
    prisma.calendarEntry.update.mockImplementation(
      (args: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...ownedEntry,
          ...args.data,
          recipe: { title: 'Recette' },
          actualRecipe: null,
        }),
    );
    prisma.recipeIngredient.findMany.mockResolvedValue([
      {
        ingredientId: 'ingredient-1',
        quantity: 200,
        unit: Unit.PIECE,
        ingredient: { name: 'Farine' },
      },
    ]);
    prisma.stock.findUnique.mockResolvedValue({
      id: 'stock-1',
      userId: 'user-1',
      ingredientId: 'ingredient-1',
      quantity: 500,
      unit: Unit.G,
    });

    await service.validate('user-1', 'entry-1', { done: true });

    expect(prisma.stock.update).not.toHaveBeenCalled();
    expect(prisma.stock.delete).not.toHaveBeenCalled();
    expect(prisma.calendarEntryConsumption.upsert).not.toHaveBeenCalled();
    expect(emailService.sendInsufficientStockEmail).not.toHaveBeenCalled();
  });

  // Les portions choisies pour ce repas peuvent différer des portions de
  // base de la recette : les quantités consommées doivent suivre le ratio.
  it('scales the consumed quantities by the chosen servings', async () => {
    prisma.calendarEntry.findUnique.mockResolvedValue({
      ...ownedEntry,
      servings: 4, // recette prévue pour 2, mais 4 portions demandées ici
    });
    prisma.calendarEntry.update.mockImplementation(
      (args: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...ownedEntry,
          ...args.data,
          recipe: { title: 'Recette' },
          actualRecipe: null,
        }),
    );
    prisma.recipe.findUnique.mockResolvedValue({ servings: 2 });
    prisma.recipeIngredient.findMany.mockResolvedValue([
      {
        ingredientId: 'ingredient-1',
        quantity: 200,
        unit: Unit.G,
        ingredient: { name: 'Farine' },
      },
    ]);
    prisma.stock.findUnique.mockResolvedValue({
      id: 'stock-1',
      userId: 'user-1',
      ingredientId: 'ingredient-1',
      quantity: 1000,
      unit: Unit.G,
    });

    await service.validate('user-1', 'entry-1', { done: true });

    // ratio 4/2 = 2 -> 200g de base devient 400g consommes
    expect(prisma.stock.update).toHaveBeenCalledWith({
      where: { id: 'stock-1' },
      data: { quantity: 600 },
    });
  });

  // Quand le stock ne couvre pas toute la recette, on consomme ce qui est
  // disponible (sans passer sous zéro, la ligne épuisée est supprimée) et on
  // notifie par email le manque.
  it('sends an insufficient stock email when stock does not cover the recipe', async () => {
    prisma.calendarEntry.findUnique.mockResolvedValue(ownedEntry);
    prisma.calendarEntry.update.mockImplementation(
      (args: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...ownedEntry,
          ...args.data,
          recipe: { title: 'Gâteau au chocolat' },
          actualRecipe: null,
        }),
    );
    prisma.recipeIngredient.findMany.mockResolvedValue([
      {
        ingredientId: 'ingredient-1',
        quantity: 300,
        unit: Unit.G,
        ingredient: { name: 'Farine' },
      },
    ]);
    prisma.stock.findUnique.mockResolvedValue({
      id: 'stock-1',
      userId: 'user-1',
      ingredientId: 'ingredient-1',
      quantity: 150,
      unit: Unit.G,
    });
    prisma.user.findUnique.mockResolvedValue({
      email: 'user@example.com',
      pseudo: 'Chef',
    });

    await service.validate('user-1', 'entry-1', { done: true });

    expect(prisma.stock.delete).toHaveBeenCalledWith({
      where: { id: 'stock-1' },
    });
    expect(prisma.stock.update).not.toHaveBeenCalled();
    expect(emailService.sendInsufficientStockEmail).toHaveBeenCalledWith(
      'user@example.com',
      'Chef',
      'Gâteau au chocolat',
      [{ ingredientName: 'Farine', missing: 150, unit: Unit.G }],
    );
  });

  // Dévalider un repas doit remettre au stock exactement ce qui avait été
  // consommé, même si le stock a changé depuis.
  it('restores exactly the consumed quantity when unvalidating a meal', async () => {
    prisma.calendarEntry.findUnique.mockResolvedValue({
      ...ownedEntry,
      done: true,
      actualRecipeId: 'recipe-1',
    });
    prisma.calendarEntry.update.mockImplementation(
      (args: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...ownedEntry,
          ...args.data,
          recipe: { title: 'Recette' },
          actualRecipe: null,
        }),
    );
    prisma.calendarEntryConsumption.findMany.mockResolvedValue([
      {
        calendarEntryId: 'entry-1',
        ingredientId: 'ingredient-1',
        quantity: 200,
        unit: Unit.G,
        ingredient: flour,
      },
    ]);
    prisma.stock.findUnique.mockResolvedValue({
      id: 'stock-1',
      ingredientId: 'ingredient-1',
      quantity: 300,
      unit: Unit.G,
    });

    await service.validate('user-1', 'entry-1', { done: false });

    expect(prisma.stock.findUnique).toHaveBeenCalledWith({
      where: {
        userId_ingredientId: {
          userId: 'user-1',
          ingredientId: 'ingredient-1',
        },
      },
    });
    expect(prisma.stock.update).toHaveBeenCalledWith({
      where: { id: 'stock-1' },
      data: { quantity: 500 },
    });
    expect(prisma.calendarEntryConsumption.deleteMany).toHaveBeenCalledWith({
      where: { calendarEntryId: 'entry-1' },
    });
  });
  it('consumes spoons of the recipe from a stock in grams through the ingredient equivalence', async () => {
    prisma.calendarEntry.findUnique.mockResolvedValue(ownedEntry);
    prisma.calendarEntry.update.mockImplementation(
      (args: { data: Record<string, unknown> }) =>
        Promise.resolve({
          ...ownedEntry,
          ...args.data,
          recipe: { title: 'Recette' },
          actualRecipe: null,
        }),
    );
    prisma.recipeIngredient.findMany.mockResolvedValue([
      {
        ingredientId: 'ingredient-1',
        quantity: 1,
        unit: Unit.CUILLERE_A_SOUPE,
        ingredient: { name: 'Farine', gramsPerTablespoon: 10 },
      },
    ]);
    prisma.stock.findUnique.mockResolvedValue({
      id: 'stock-1',
      userId: 'user-1',
      ingredientId: 'ingredient-1',
      quantity: 500,
      unit: Unit.G,
    });

    await service.validate('user-1', 'entry-1', { done: true });

    // servings du repas 2 pour 2 portions de base : 1 c. à soupe = 10 g
    expect(prisma.stock.update).toHaveBeenCalledWith({
      where: { id: 'stock-1' },
      data: { quantity: 490 },
    });
  });

  describe('appartenance des recettes', () => {
    const createDto = {
      recipeId: 'recipe-1',
      plannedDate: ownedEntry.plannedDate,
      mealSlot: MealSlot.MIDI,
      servings: 2,
    };

    it('vérifie la recette planifiée avant de créer une entrée', async () => {
      prisma.calendarEntry.create.mockResolvedValue(ownedEntry);

      await service.create('user-1', createDto);

      expect(recipesService.ensureOwnedRecipe).toHaveBeenCalledWith(
        'user-1',
        'recipe-1',
      );
    });

    it("refuse une recette d'un autre utilisateur à la création (403), sans écriture", async () => {
      recipesService.ensureOwnedRecipe.mockRejectedValue(
        new ForbiddenException(ACCESS_DENIED_MESSAGE),
      );

      await expect(service.create('user-1', createDto)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(prisma.calendarEntry.create).not.toHaveBeenCalled();
    });

    it('refuse une recette introuvable à la création (404), sans écriture', async () => {
      recipesService.ensureOwnedRecipe.mockRejectedValue(
        new NotFoundException('Recette introuvable'),
      );

      await expect(service.create('user-1', createDto)).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(prisma.calendarEntry.create).not.toHaveBeenCalled();
    });

    it('vérifie la recette de remplacement à la validation', async () => {
      prisma.calendarEntry.findUnique.mockResolvedValue(ownedEntry);
      prisma.calendarEntry.update.mockResolvedValue({
        ...ownedEntry,
        recipe: { id: 'recipe-1', title: 'Recette' },
        actualRecipe: { id: 'recipe-2', title: 'Autre' },
      });

      await service.validate('user-1', 'entry-1', {
        done: true,
        actualRecipeId: 'recipe-2',
      });

      expect(recipesService.ensureOwnedRecipe).toHaveBeenCalledWith(
        'user-1',
        'recipe-2',
      );
    });

    it("refuse une recette d'un autre utilisateur à la validation (403), avant tout accès au stock", async () => {
      prisma.calendarEntry.findUnique.mockResolvedValue(ownedEntry);
      recipesService.ensureOwnedRecipe.mockRejectedValue(
        new ForbiddenException(ACCESS_DENIED_MESSAGE),
      );

      await expect(
        service.validate('user-1', 'entry-1', {
          done: true,
          actualRecipeId: 'recipe-2',
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.calendarEntryConsumption.deleteMany).not.toHaveBeenCalled();
      expect(prisma.stock.create).not.toHaveBeenCalled();
      expect(prisma.stock.update).not.toHaveBeenCalled();
      expect(prisma.stock.delete).not.toHaveBeenCalled();
      expect(prisma.calendarEntry.update).not.toHaveBeenCalled();
      expect(emailService.sendInsufficientStockEmail).not.toHaveBeenCalled();
    });

    it('ne contrôle pas de recette quand on dévalide un repas', async () => {
      prisma.calendarEntry.findUnique.mockResolvedValue({
        ...ownedEntry,
        done: true,
        actualRecipeId: 'recipe-1',
      });
      prisma.calendarEntry.update.mockResolvedValue({
        ...ownedEntry,
        recipe: { id: 'recipe-1', title: 'Recette' },
        actualRecipe: null,
      });

      await service.validate('user-1', 'entry-1', { done: false });

      expect(recipesService.ensureOwnedRecipe).not.toHaveBeenCalled();
    });

    it('move() ne renvoie que l’identifiant et le titre des recettes', async () => {
      prisma.calendarEntry.findUnique.mockResolvedValue(ownedEntry);
      prisma.calendarEntry.update.mockResolvedValue(ownedEntry);

      await service.move('user-1', 'entry-1', {
        plannedDate: new Date('2026-07-07'),
        mealSlot: MealSlot.SOIR,
      });

      expect(prisma.calendarEntry.update).toHaveBeenCalledWith(
        expect.objectContaining({
          include: {
            recipe: { select: { id: true, title: true } },
            actualRecipe: { select: { id: true, title: true } },
          },
        }),
      );
    });

    it('ne renvoie que l’identifiant et le titre des recettes', async () => {
      prisma.calendarEntry.findMany.mockResolvedValue([]);

      await service.findRange(
        'user-1',
        new Date('2026-07-01'),
        new Date('2026-07-31'),
      );

      expect(prisma.calendarEntry.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          include: {
            recipe: { select: { id: true, title: true } },
            actualRecipe: { select: { id: true, title: true } },
          },
        }),
      );
    });
  });

  describe('demandes simultanées sur un même repas', () => {
    const entryWithRecipes = {
      ...ownedEntry,
      recipe: { id: 'recipe-1', title: 'Recette' },
      actualRecipe: null,
    };
    const prismaError = (code: string) =>
      new Prisma.PrismaClientKnownRequestError('erreur', {
        code,
        clientVersion: '7.8.0',
      });

    beforeEach(() => {
      prisma.calendarEntry.findUnique.mockResolvedValue(ownedEntry);
      prisma.calendarEntry.update.mockResolvedValue(entryWithRecipes);
    });

    it("écrit l'entrée (verrou de ligne) avant de lire les consommations", async () => {
      await service.validate('user-1', 'entry-1', { done: true });

      expect(prisma.calendarEntry.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'entry-1', userId: 'user-1' } }),
      );
      const lock = prisma.calendarEntry.update.mock.invocationCallOrder[0];
      const read =
        prisma.calendarEntryConsumption.findMany.mock.invocationCallOrder[0];
      expect(lock).toBeLessThan(read);
    });

    it('ne restitue rien quand une autre demande a déjà retiré les consommations (dévalidation)', async () => {
      prisma.calendarEntryConsumption.findMany.mockResolvedValue([]);

      const result = await service.validate('user-1', 'entry-1', {
        done: false,
      });

      expect(result).toBe(entryWithRecipes);
      expect(prisma.stock.create).not.toHaveBeenCalled();
      expect(prisma.stock.update).not.toHaveBeenCalled();
    });

    it('restitue chaque consommation lue après le verrou, une seule fois', async () => {
      prisma.calendarEntryConsumption.findMany.mockResolvedValue([
        {
          ingredientId: 'ingredient-1',
          quantity: 200,
          unit: Unit.G,
          ingredient: flour,
        },
      ]);
      prisma.stock.findUnique.mockResolvedValue({
        id: 'stock-1',
        ingredientId: 'ingredient-1',
        quantity: 300,
        unit: Unit.G,
      });

      await service.validate('user-1', 'entry-1', { done: false });

      expect(prisma.stock.update).toHaveBeenCalledTimes(1);
      expect(prisma.stock.update).toHaveBeenCalledWith({
        where: { id: 'stock-1' },
        data: { quantity: 500 },
      });
      expect(prisma.calendarEntryConsumption.deleteMany).toHaveBeenCalledTimes(
        1,
      );
    });

    it("traduit un conflit d'écriture ou un interblocage en 409 en français", async () => {
      prisma.calendarEntry.update.mockRejectedValue(prismaError('P2034'));

      const attempt = service.validate('user-1', 'entry-1', { done: true });

      await expect(attempt).rejects.toBeInstanceOf(ConflictException);
      await expect(attempt).rejects.toThrow(CONCURRENT_OPERATION_MESSAGE);
      expect(emailService.sendInsufficientStockEmail).not.toHaveBeenCalled();
    });

    it('traduit aussi un conflit survenu pendant les mouvements de stock', async () => {
      prisma.calendarEntryConsumption.findMany.mockRejectedValue(
        prismaError('P2034'),
      );

      await expect(
        service.validate('user-1', 'entry-1', { done: false }),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('répond 404 si le repas a disparu entre le contrôle et le verrou', async () => {
      prisma.calendarEntry.update.mockRejectedValue(prismaError('P2025'));

      await expect(
        service.validate('user-1', 'entry-1', { done: true }),
      ).rejects.toThrow(
        new NotFoundException('Repas introuvable dans le calendrier'),
      );
      expect(prisma.stock.create).not.toHaveBeenCalled();
    });

    it('ne déguise pas une autre erreur de base en conflit', async () => {
      const unexpected = prismaError('P2003');
      prisma.calendarEntry.update.mockRejectedValue(unexpected);

      await expect(
        service.validate('user-1', 'entry-1', { done: true }),
      ).rejects.toBe(unexpected);
    });

    it("traduit un interblocage PostgreSQL (erreur de l'adaptateur sans code Prisma) en 409", async () => {
      const deadlock = Object.assign(new Error('deadlock detected'), {
        name: 'DriverAdapterError',
        cause: { originalCode: '40P01', kind: 'postgres' },
      });
      prisma.calendarEntryConsumption.findMany.mockRejectedValue(deadlock);

      await expect(
        service.validate('user-1', 'entry-1', { done: false }),
      ).rejects.toThrow(new ConflictException(CONCURRENT_OPERATION_MESSAGE));
    });

    describe('ligne de stock disparue entre la lecture et l’écriture', () => {
      const line = {
        ingredientId: 'ingredient-1',
        quantity: 200,
        unit: Unit.G,
        ingredient: { name: 'Farine' },
      };
      const stock = {
        id: 'stock-1',
        ingredientId: 'ingredient-1',
        quantity: 500,
        unit: Unit.G,
      };

      beforeEach(() => {
        prisma.recipeIngredient.findMany.mockResolvedValue([line]);
        prisma.stock.findUnique.mockResolvedValue(stock);
      });

      it('répond 409 (et non 500) quand la mise à jour trouve la ligne supprimée', async () => {
        prisma.stock.update.mockRejectedValue(prismaError('P2025'));

        await expect(
          service.validate('user-1', 'entry-1', { done: true }),
        ).rejects.toThrow(new ConflictException(CONCURRENT_OPERATION_MESSAGE));
        expect(prisma.calendarEntryConsumption.upsert).not.toHaveBeenCalled();
      });

      it('répond 409 (et non 500) quand la suppression trouve la ligne déjà supprimée', async () => {
        prisma.stock.findUnique.mockResolvedValue({ ...stock, quantity: 200 });
        prisma.stock.delete.mockRejectedValue(prismaError('P2025'));

        await expect(
          service.validate('user-1', 'entry-1', { done: true }),
        ).rejects.toThrow(new ConflictException(CONCURRENT_OPERATION_MESSAGE));
      });
    });

    describe('ordre de parcours des lignes de stock', () => {
      type StockArgs = {
        where: { userId_ingredientId: { ingredientId: string } };
      };
      // Journal commun : une entrée par accès à une ligne de stock.
      let accesses: string[];

      beforeEach(() => {
        accesses = [];
        // Chaque restitution ou consommation commence par lire la ligne de stock
        // de son ingrédient : c'est cette lecture qui date l'accès.
        prisma.stock.findUnique.mockImplementation((args: StockArgs) => {
          accesses.push(args.where.userId_ingredientId.ingredientId);
          return Promise.resolve(null);
        });
      });

      const recipeLine = (ingredientId: string) => ({
        ingredientId,
        quantity: 10,
        unit: Unit.G,
        ingredient: { name: ingredientId },
      });
      const consumption = (ingredientId: string) => ({
        ingredientId,
        quantity: 10,
        unit: Unit.G,
        ingredient: { ...flour, id: ingredientId, name: ingredientId },
      });

      it('restitue et consomme par identifiant d’ingrédient croissant, quel que soit l’ordre de lecture', async () => {
        prisma.calendarEntryConsumption.findMany.mockResolvedValue([
          consumption('ing-c'),
          consumption('ing-a'),
        ]);
        prisma.recipeIngredient.findMany.mockResolvedValue([
          recipeLine('ing-d'),
          recipeLine('ing-b'),
          recipeLine('ing-a'),
        ]);

        await service.validate('user-1', 'entry-1', { done: true });

        // a : restitué puis consommé ; b : consommé ; c : restitué ; d : consommé.
        expect(accesses).toEqual(['ing-a', 'ing-a', 'ing-b', 'ing-c', 'ing-d']);
      });

      it('dévalide en restituant par identifiant croissant', async () => {
        prisma.calendarEntryConsumption.findMany.mockResolvedValue([
          consumption('ing-b'),
          consumption('ing-a'),
          consumption('ing-c'),
        ]);

        await service.validate('user-1', 'entry-1', { done: false });

        expect(accesses).toEqual(['ing-a', 'ing-b', 'ing-c']);
      });

      it('valide en consommant par identifiant croissant', async () => {
        prisma.recipeIngredient.findMany.mockResolvedValue([
          recipeLine('ing-c'),
          recipeLine('ing-a'),
          recipeLine('ing-b'),
        ]);

        await service.validate('user-1', 'entry-1', { done: true });

        expect(accesses).toEqual(['ing-a', 'ing-b', 'ing-c']);
      });

      it('efface l’ancien historique avant de consommer (une seule consommation par ingrédient)', async () => {
        prisma.calendarEntryConsumption.findMany.mockResolvedValue([
          consumption('ing-a'),
        ]);
        prisma.recipeIngredient.findMany.mockResolvedValue([
          recipeLine('ing-a'),
        ]);
        prisma.stock.findUnique.mockResolvedValue({
          id: 'stock-a',
          ingredientId: 'ing-a',
          quantity: 100,
          unit: Unit.G,
        });

        await service.validate('user-1', 'entry-1', { done: true });

        const cleared =
          prisma.calendarEntryConsumption.deleteMany.mock
            .invocationCallOrder[0];
        const written =
          prisma.calendarEntryConsumption.upsert.mock.invocationCallOrder[0];
        expect(cleared).toBeLessThan(written);
      });
    });

    describe('verrou de stock de l’utilisateur (#142)', () => {
      const recipeLine = {
        ingredientId: 'ing-a',
        quantity: 10,
        unit: Unit.G,
        ingredient: { name: 'Farine' },
      };
      const consumption = {
        ingredientId: 'ing-b',
        quantity: 10,
        unit: Unit.G,
        ingredient: { ...flour, id: 'ing-b', name: 'Sucre' },
      };
      // Journal commun : l'ordre exact des accès, du verrou de l'entrée aux
      // lignes de stock.
      let journal: string[];
      // Les deux requêtes brutes d'une écriture de stock, dans l'ordre : le délai
      // d'attente des verrous, puis le verrou de l'utilisateur.
      const recordSql = () =>
        jest.fn().mockImplementation((parts: string[]) => {
          journal.push(
            parts.join('?').includes('set_config')
              ? 'délai de verrou'
              : 'verrou utilisateur',
          );
          return Promise.resolve([]);
        });
      const record = (label: string, result: unknown) =>
        jest.fn().mockImplementation(() => {
          journal.push(label);
          return Promise.resolve(result);
        });

      beforeEach(() => {
        journal = [];
        prisma.calendarEntry.update = record('entrée', entryWithRecipes);
        prisma.$queryRaw = recordSql();
        prisma.calendarEntryConsumption.findMany = record(
          'lecture historique',
          [consumption],
        );
        prisma.recipeIngredient.findMany.mockResolvedValue([recipeLine]);
        prisma.stock.create = record('écriture stock', {});
        prisma.stock.findUnique = record('lecture stock', null);
      });

      it('prend le verrou après celui de l’entrée et avant toute lecture ou écriture de stock', async () => {
        await service.validate('user-1', 'entry-1', { done: true });

        expect(journal).toEqual([
          'délai de verrou',
          'entrée',
          'verrou utilisateur',
          'lecture historique',
          'lecture stock',
          'lecture stock',
          'écriture stock',
        ]);
      });

      it('le prend aussi à la dévalidation, une seule fois par demande', async () => {
        await service.validate('user-1', 'entry-1', { done: false });

        expect(
          journal.filter((label) => label === 'verrou utilisateur'),
        ).toHaveLength(1);
        expect(journal.slice(0, 4)).toEqual([
          'délai de verrou',
          'entrée',
          'verrou utilisateur',
          'lecture historique',
        ]);
      });

      it('dérive la clé de l’utilisateur du jeton, pas du corps de la demande', async () => {
        await service.validate('user-1', 'entry-1', { done: true });

        const values = (prisma.$queryRaw.mock.calls[1] as unknown[]).slice(1);
        expect(values).toHaveLength(1);
        expect(String(values[0])).toContain('user-1');
      });

      it('ne le prend pas pour un repas d’un autre utilisateur (403, aucune écriture)', async () => {
        prisma.calendarEntry.findUnique.mockResolvedValue({
          ...ownedEntry,
          userId: 'someone-else',
        });

        await expect(
          service.validate('user-1', 'entry-1', { done: true }),
        ).rejects.toBeInstanceOf(ForbiddenException);

        expect(prisma.$queryRaw).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });

      it('ne le prend pas pour une recette d’un autre utilisateur (403 avant la transaction)', async () => {
        recipesService.ensureOwnedRecipe.mockRejectedValue(
          new ForbiddenException(ACCESS_DENIED_MESSAGE),
        );

        await expect(
          service.validate('user-1', 'entry-1', { done: true }),
        ).rejects.toBeInstanceOf(ForbiddenException);

        expect(prisma.$queryRaw).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });

      it('ne le prend pas quand le repas a disparu avant le verrou de l’entrée (404)', async () => {
        prisma.calendarEntry.update.mockRejectedValue(prismaError('P2025'));

        await expect(
          service.validate('user-1', 'entry-1', { done: true }),
        ).rejects.toBeInstanceOf(NotFoundException);

        expect(journal).not.toContain('verrou utilisateur');
      });

      it('répond 409 sans toucher au stock si la prise du verrou est annulée par la base', async () => {
        prisma.$queryRaw.mockResolvedValueOnce([]).mockRejectedValue(
          Object.assign(new Error('deadlock detected'), {
            name: 'DriverAdapterError',
            cause: { originalCode: '40P01', kind: 'postgres' },
          }),
        );

        await expect(
          service.validate('user-1', 'entry-1', { done: true }),
        ).rejects.toThrow(new ConflictException(CONCURRENT_OPERATION_MESSAGE));

        expect(prisma.calendarEntryConsumption.findMany).not.toHaveBeenCalled();
        expect(prisma.stock.create).not.toHaveBeenCalled();
        expect(emailService.sendInsufficientStockEmail).not.toHaveBeenCalled();
      });
    });
  });

  describe('file des écritures et attente de verrou (#142)', () => {
    const entryWithRecipes = {
      ...ownedEntry,
      recipe: { id: 'recipe-1', title: 'Recette' },
      actualRecipe: null,
    };
    const lockTimeout = () =>
      Object.assign(new Error('canceling statement due to lock timeout'), {
        name: 'DriverAdapterError',
        cause: { originalCode: '55P03', kind: 'postgres' },
      });
    const expired = () =>
      new Prisma.PrismaClientKnownRequestError('Transaction API error', {
        code: 'P2028',
        clientVersion: '7.8.0',
      });

    beforeEach(() => {
      prisma.calendarEntry.findUnique.mockResolvedValue(ownedEntry);
      prisma.calendarEntry.update.mockResolvedValue(entryWithRecipes);
    });

    it('passe par la file de l’utilisateur du jeton, une fois les contrôles d’appartenance faits', async () => {
      const run = jest.spyOn(queue, 'run');

      await service.validate('user-1', 'entry-1', { done: true });

      expect(run).toHaveBeenCalledTimes(1);
      expect(run).toHaveBeenCalledWith('user-1', expect.any(Function));
      expect(
        recipesService.ensureOwnedRecipe.mock.invocationCallOrder[0],
      ).toBeLessThan(run.mock.invocationCallOrder[0]);
      expect(queue.trackedUsers).toBe(0);
    });

    it('n’entre pas dans la file pour un repas ou une recette refusés (403)', async () => {
      const run = jest.spyOn(queue, 'run');
      prisma.calendarEntry.findUnique.mockResolvedValue({
        ...ownedEntry,
        userId: 'someone-else',
      });
      await expect(
        service.validate('user-1', 'entry-1', { done: true }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      prisma.calendarEntry.findUnique.mockResolvedValue(ownedEntry);
      recipesService.ensureOwnedRecipe.mockRejectedValue(
        new ForbiddenException(ACCESS_DENIED_MESSAGE),
      );
      await expect(
        service.validate('user-1', 'entry-1', { done: true }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(run).not.toHaveBeenCalled();
    });

    it('refuse tout de suite quand la file est pleine : aucune transaction, aucune écriture', async () => {
      jest.spyOn(queue, 'run').mockRejectedValue(new StockQueueFullException());

      await expect(
        service.validate('user-1', 'entry-1', { done: true }),
      ).rejects.toBeInstanceOf(StockQueueFullException);

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.calendarEntry.update).not.toHaveBeenCalled();
      expect(prisma.stock.create).not.toHaveBeenCalled();
      expect(emailService.sendInsufficientStockEmail).not.toHaveBeenCalled();
    });

    it.each([
      ['verrou de l’utilisateur non obtenu à temps (55P03)', lockTimeout],
      ['transaction expirée ou connexion non obtenue (P2028)', expired],
    ])('%s : 503 sans rien écrire', async (_name, makeError) => {
      prisma.$queryRaw.mockResolvedValueOnce([]).mockRejectedValue(makeError());

      const attempt = service.validate('user-1', 'entry-1', { done: true });

      await expect(attempt).rejects.toBeInstanceOf(StockBusyException);
      await expect(attempt).rejects.toThrow(STOCK_BUSY_MESSAGE);
      expect(prisma.calendarEntryConsumption.findMany).not.toHaveBeenCalled();
      expect(prisma.stock.create).not.toHaveBeenCalled();
      expect(prisma.stock.update).not.toHaveBeenCalled();
      expect(prisma.stock.delete).not.toHaveBeenCalled();
      expect(emailService.sendInsufficientStockEmail).not.toHaveBeenCalled();
    });

    it('verrou de l’entrée non obtenu à temps : 503, le stock n’est pas touché', async () => {
      prisma.calendarEntry.update.mockRejectedValue(lockTimeout());

      await expect(
        service.validate('user-1', 'entry-1', { done: true }),
      ).rejects.toBeInstanceOf(StockBusyException);

      expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
      expect(prisma.stock.create).not.toHaveBeenCalled();
    });

    it('libère la file après un échec : la demande suivante passe', async () => {
      prisma.$queryRaw
        .mockResolvedValueOnce([])
        .mockRejectedValueOnce(lockTimeout());
      await expect(
        service.validate('user-1', 'entry-1', { done: true }),
      ).rejects.toBeInstanceOf(StockBusyException);

      await expect(
        service.validate('user-1', 'entry-1', { done: true }),
      ).resolves.toBe(entryWithRecipes);
      expect(queue.trackedUsers).toBe(0);
    });
  });

  // #143 : supprimer un repas déjà validé rend le stock consommé, comme une
  // dévalidation suivie d'une suppression, avec les garanties de `validate`.
  describe('suppression d’un repas (#143)', () => {
    const doneEntry = {
      ...ownedEntry,
      done: true,
      actualRecipeId: 'recipe-1',
    };
    const prismaError = (code: string) =>
      new Prisma.PrismaClientKnownRequestError('erreur', {
        code,
        clientVersion: '7.8.0',
      });
    const lockTimeout = () =>
      Object.assign(new Error('canceling statement due to lock timeout'), {
        name: 'DriverAdapterError',
        cause: { originalCode: '55P03', kind: 'postgres' },
      });
    const consumption = (
      ingredientId: string,
      quantity: number,
      unit: Unit = Unit.G,
    ) => ({
      calendarEntryId: 'entry-1',
      ingredientId,
      quantity,
      unit,
      ingredient: { ...flour, id: ingredientId, name: `Nom ${ingredientId}` },
    });
    const stockRow = (ingredientId: string, quantity: number, unit: Unit) => ({
      id: `stock-${ingredientId}`,
      ingredientId,
      quantity,
      unit,
    });
    // Journal commun : l'ordre exact des accès, de l'entrée à sa suppression.
    let journal: string[];
    const record = (label: string, result: unknown) =>
      jest.fn().mockImplementation(() => {
        journal.push(label);
        return Promise.resolve(result);
      });
    let warn: jest.SpyInstance<
      void,
      [message: unknown, ...optionalParams: unknown[]]
    >;

    beforeEach(() => {
      journal = [];
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      prisma.calendarEntry.findUnique.mockResolvedValue(doneEntry);
      prisma.calendarEntry.update = record('entrée', doneEntry);
      prisma.calendarEntry.delete = record('suppression entrée', doneEntry);
      prisma.calendarEntryConsumption.findMany = record('lecture historique', [
        consumption('ing-a', 200),
      ]);
      prisma.calendarEntryConsumption.deleteMany = record(
        'effacement historique',
        { count: 1 },
      );
      prisma.stock.findUnique = record(
        'lecture stock',
        stockRow('ing-a', 300, Unit.G),
      );
      prisma.stock.update = record('écriture stock', {});
      prisma.$queryRaw = jest.fn().mockImplementation((parts: string[]) => {
        journal.push(
          parts.join('?').includes('set_config')
            ? 'délai de verrou'
            : 'verrou utilisateur',
        );
        return Promise.resolve([]);
      });
    });

    afterEach(() => {
      warn.mockRestore();
    });

    describe('repas validé', () => {
      it('rend le stock, puis supprime l’entrée : verrou de l’entrée, verrou de stock, restitution, suppression', async () => {
        await expect(service.remove('user-1', 'entry-1')).resolves.toBe(
          undefined,
        );

        expect(journal).toEqual([
          'délai de verrou',
          'entrée',
          'verrou utilisateur',
          'lecture historique',
          'effacement historique',
          'lecture stock',
          'écriture stock',
          'suppression entrée',
        ]);
        expect(prisma.stock.update).toHaveBeenCalledWith({
          where: { id: 'stock-ing-a' },
          data: { quantity: 500 },
        });
        expect(prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(prisma.calendarEntry.deleteMany).not.toHaveBeenCalled();
      });

      it('écrit l’entrée avec son identifiant ET celui de l’utilisateur du jeton', async () => {
        await service.remove('user-1', 'entry-1');

        expect(prisma.calendarEntry.update).toHaveBeenCalledWith(
          expect.objectContaining({
            where: { id: 'entry-1', userId: 'user-1' },
          }),
        );
        expect(prisma.calendarEntry.delete).toHaveBeenCalledWith({
          where: { id: 'entry-1', userId: 'user-1' },
        });
        const values = (prisma.$queryRaw.mock.calls[1] as unknown[]).slice(1);
        expect(String(values[0])).toContain('user-1');
      });

      it('restitue chaque consommation par identifiant d’ingrédient croissant', async () => {
        prisma.calendarEntryConsumption.findMany = record(
          'lecture historique',
          [
            consumption('ing-c', 30),
            consumption('ing-a', 10),
            consumption('ing-b', 20),
          ],
        );
        prisma.stock.findUnique = jest
          .fn()
          .mockImplementation(
            (args: {
              where: { userId_ingredientId: { ingredientId: string } };
            }) =>
              Promise.resolve(
                stockRow(
                  args.where.userId_ingredientId.ingredientId,
                  100,
                  Unit.G,
                ),
              ),
          );

        await service.remove('user-1', 'entry-1');

        const calls = prisma.stock.update.mock.calls as [
          { where: { id: string } },
        ][];
        const restored = calls.map(([args]) => args.where.id);
        expect(restored).toEqual(['stock-ing-a', 'stock-ing-b', 'stock-ing-c']);
      });

      it('rend dans l’unité du stock après un changement d’unité (0,2 kg et non 200)', async () => {
        prisma.stock.findUnique = record(
          'lecture stock',
          stockRow('ing-a', 0.3, Unit.KG),
        );

        await service.remove('user-1', 'entry-1');

        expect(prisma.stock.update).toHaveBeenCalledWith({
          where: { id: 'stock-ing-a' },
          data: { quantity: 0.5 },
        });
        expect(prisma.calendarEntry.delete).toHaveBeenCalled();
      });

      it('recrée la ligne de stock disparue', async () => {
        prisma.stock.findUnique = record('lecture stock', null);
        prisma.stock.create = record('création stock', {});

        await service.remove('user-1', 'entry-1');

        expect(prisma.stock.create).toHaveBeenCalledWith({
          data: {
            userId: 'user-1',
            ingredientId: 'ing-a',
            quantity: 200,
            unit: Unit.G,
          },
        });
        expect(journal.at(-1)).toBe('suppression entrée');
      });

      it('unités incompatibles : avertissement, stock intact, repas tout de même supprimé', async () => {
        prisma.stock.findUnique = record(
          'lecture stock',
          stockRow('ing-a', 3, Unit.PIECE),
        );

        await expect(service.remove('user-1', 'entry-1')).resolves.toBe(
          undefined,
        );

        expect(warn).toHaveBeenCalledTimes(1);
        expect(prisma.stock.update).not.toHaveBeenCalled();
        expect(prisma.stock.create).not.toHaveBeenCalled();
        expect(prisma.calendarEntry.delete).toHaveBeenCalled();
      });

      it('repas validé sans consommation : rien à rendre, repas supprimé', async () => {
        prisma.calendarEntryConsumption.findMany = record(
          'lecture historique',
          [],
        );

        await service.remove('user-1', 'entry-1');

        expect(prisma.stock.findUnique).not.toHaveBeenCalled();
        expect(prisma.stock.update).not.toHaveBeenCalled();
        expect(prisma.stock.create).not.toHaveBeenCalled();
        expect(prisma.calendarEntry.delete).toHaveBeenCalledTimes(1);
      });

      it('ne consomme jamais de stock (aucune lecture de recette)', async () => {
        await service.remove('user-1', 'entry-1');

        expect(prisma.recipe.findUnique).not.toHaveBeenCalled();
        expect(prisma.recipeIngredient.findMany).not.toHaveBeenCalled();
        expect(prisma.calendarEntryConsumption.upsert).not.toHaveBeenCalled();
        expect(emailService.sendInsufficientStockEmail).not.toHaveBeenCalled();
      });

      it('passe par la file de l’utilisateur du jeton, une fois l’appartenance vérifiée', async () => {
        const run = jest.spyOn(queue, 'run');

        await service.remove('user-1', 'entry-1');

        expect(run).toHaveBeenCalledTimes(1);
        expect(run).toHaveBeenCalledWith('user-1', expect.any(Function));
        expect(
          prisma.calendarEntry.findUnique.mock.invocationCallOrder[0],
        ).toBeLessThan(run.mock.invocationCallOrder[0]);
        expect(queue.trackedUsers).toBe(0);
      });

      it('refuse tout de suite quand la file est pleine : aucune transaction, aucune écriture', async () => {
        jest
          .spyOn(queue, 'run')
          .mockRejectedValue(new StockQueueFullException());

        await expect(
          service.remove('user-1', 'entry-1'),
        ).rejects.toBeInstanceOf(StockQueueFullException);

        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.calendarEntry.delete).not.toHaveBeenCalled();
        expect(prisma.stock.update).not.toHaveBeenCalled();
      });

      it('répond 404 si le repas a disparu avant le verrou de l’entrée : ni verrou de stock, ni écriture', async () => {
        prisma.calendarEntry.update = jest
          .fn()
          .mockRejectedValue(prismaError('P2025'));

        await expect(
          service.remove('user-1', 'entry-1'),
        ).rejects.toBeInstanceOf(NotFoundException);

        expect(journal).toEqual(['délai de verrou']);
        expect(prisma.calendarEntry.delete).not.toHaveBeenCalled();
        expect(prisma.stock.update).not.toHaveBeenCalled();
      });

      it.each([
        ['verrou de l’entrée non obtenu à temps', 'entrée'],
        ['verrou de stock non obtenu à temps', 'verrou utilisateur'],
      ])('%s : 503, rien n’est supprimé ni rendu', async (_name, step) => {
        if (step === 'entrée') {
          prisma.calendarEntry.update = jest
            .fn()
            .mockRejectedValue(lockTimeout());
        } else {
          prisma.$queryRaw
            .mockResolvedValueOnce([])
            .mockRejectedValue(lockTimeout());
        }

        const attempt = service.remove('user-1', 'entry-1');

        await expect(attempt).rejects.toBeInstanceOf(StockBusyException);
        await expect(attempt).rejects.toThrow(STOCK_BUSY_MESSAGE);
        expect(prisma.calendarEntry.delete).not.toHaveBeenCalled();
        expect(prisma.stock.update).not.toHaveBeenCalled();
      });

      it('interblocage : 409 en français, le repas n’est pas supprimé', async () => {
        prisma.calendarEntry.update = jest.fn().mockRejectedValue(
          Object.assign(new Error('deadlock detected'), {
            name: 'DriverAdapterError',
            cause: { originalCode: '40P01', kind: 'postgres' },
          }),
        );

        await expect(service.remove('user-1', 'entry-1')).rejects.toThrow(
          new ConflictException(CONCURRENT_OPERATION_MESSAGE),
        );

        expect(prisma.calendarEntry.delete).not.toHaveBeenCalled();
      });

      it('ligne de stock disparue pendant la restitution : 409, le repas n’est pas supprimé', async () => {
        prisma.stock.update = jest.fn().mockRejectedValue(prismaError('P2025'));

        await expect(service.remove('user-1', 'entry-1')).rejects.toThrow(
          new ConflictException(CONCURRENT_OPERATION_MESSAGE),
        );

        expect(prisma.calendarEntry.delete).not.toHaveBeenCalled();
      });

      it('ne déguise pas une autre erreur de base en conflit', async () => {
        const failure = new Error('connexion perdue');
        prisma.calendarEntry.delete = jest.fn().mockRejectedValue(failure);

        await expect(service.remove('user-1', 'entry-1')).rejects.toBe(failure);
      });

      it('libère la file après un échec : la demande suivante passe', async () => {
        prisma.calendarEntry.update = jest
          .fn()
          .mockRejectedValueOnce(lockTimeout())
          .mockResolvedValue(doneEntry);

        await expect(
          service.remove('user-1', 'entry-1'),
        ).rejects.toBeInstanceOf(StockBusyException);
        await expect(
          service.remove('user-1', 'entry-1'),
        ).resolves.toBeUndefined();

        expect(queue.trackedUsers).toBe(0);
      });
    });

    describe('repas non validé', () => {
      beforeEach(() => {
        prisma.calendarEntry.findUnique.mockResolvedValue(ownedEntry);
        prisma.calendarEntry.deleteMany = record('suppression simple', {
          count: 1,
        });
      });

      it('supprime sans transaction, sans verrou de stock, sans file et sans toucher au stock', async () => {
        const run = jest.spyOn(queue, 'run');

        await expect(service.remove('user-1', 'entry-1')).resolves.toBe(
          undefined,
        );

        expect(prisma.calendarEntry.deleteMany).toHaveBeenCalledWith({
          where: { id: 'entry-1', userId: 'user-1', done: false },
        });
        expect(journal).toEqual(['suppression simple']);
        expect(run).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.$queryRaw).not.toHaveBeenCalled();
        expect(prisma.stock.findUnique).not.toHaveBeenCalled();
        expect(prisma.stock.update).not.toHaveBeenCalled();
      });

      it('validation simultanée gagnante : bascule sur le chemin complet et rend le stock', async () => {
        prisma.calendarEntry.deleteMany = record('suppression simple', {
          count: 0,
        });

        await service.remove('user-1', 'entry-1');

        expect(journal).toEqual([
          'suppression simple',
          'délai de verrou',
          'entrée',
          'verrou utilisateur',
          'lecture historique',
          'effacement historique',
          'lecture stock',
          'écriture stock',
          'suppression entrée',
        ]);
        expect(prisma.stock.update).toHaveBeenCalledWith({
          where: { id: 'stock-ing-a' },
          data: { quantity: 500 },
        });
      });

      it('repas supprimé entre-temps par une autre demande : 404, aucun mouvement de stock', async () => {
        prisma.calendarEntry.deleteMany = record('suppression simple', {
          count: 0,
        });
        prisma.calendarEntry.update = jest
          .fn()
          .mockRejectedValue(prismaError('P2025'));

        await expect(
          service.remove('user-1', 'entry-1'),
        ).rejects.toBeInstanceOf(NotFoundException);

        expect(prisma.calendarEntry.delete).not.toHaveBeenCalled();
        expect(prisma.stock.update).not.toHaveBeenCalled();
      });
    });

    describe('contrôles d’appartenance', () => {
      it('repas introuvable (par exemple supprimé deux fois) : 404, aucune écriture', async () => {
        prisma.calendarEntry.findUnique.mockResolvedValue(null);

        await expect(
          service.remove('user-1', 'entry-1'),
        ).rejects.toBeInstanceOf(NotFoundException);

        expect(prisma.calendarEntry.deleteMany).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.stock.update).not.toHaveBeenCalled();
      });

      it.each([
        ['validé', true],
        ['non validé', false],
      ])(
        'repas %s d’un autre utilisateur : 403 sans file ni écriture',
        async (_name, done) => {
          const run = jest.spyOn(queue, 'run');
          prisma.calendarEntry.findUnique.mockResolvedValue({
            ...ownedEntry,
            done,
            userId: 'someone-else',
          });

          await expect(
            service.remove('user-1', 'entry-1'),
          ).rejects.toBeInstanceOf(ForbiddenException);

          expect(run).not.toHaveBeenCalled();
          expect(prisma.$transaction).not.toHaveBeenCalled();
          expect(prisma.$queryRaw).not.toHaveBeenCalled();
          expect(prisma.calendarEntry.deleteMany).not.toHaveBeenCalled();
          expect(prisma.calendarEntry.delete).not.toHaveBeenCalled();
          expect(prisma.stock.update).not.toHaveBeenCalled();
        },
      );
    });
  });

  // #147 : l'unité de l'ingrédient a pu changer entre la validation et la
  // dévalidation (le stock est converti, pas l'historique des consommations) :
  // la restitution convertit toujours vers l'unité de la ligne de stock.
  describe('restitution après un changement d’unité (#147)', () => {
    const entryWithRecipes = {
      ...ownedEntry,
      recipe: { id: 'recipe-1', title: 'Recette' },
      actualRecipe: null,
    };
    const consumed = (
      quantity: number,
      unit: Unit,
      ingredient: Record<string, unknown> = {},
    ) => [
      {
        calendarEntryId: 'entry-1',
        ingredientId: 'ingredient-1',
        quantity,
        unit,
        ingredient: { ...flour, ...ingredient },
      },
    ];
    const stockRow = (quantity: number, unit: Unit) => ({
      id: 'stock-1',
      ingredientId: 'ingredient-1',
      quantity,
      unit,
    });
    let warn: jest.SpyInstance<
      void,
      [message: unknown, ...optionalParams: unknown[]]
    >;

    beforeEach(() => {
      prisma.calendarEntry.findUnique.mockResolvedValue({
        ...ownedEntry,
        done: true,
        actualRecipeId: 'recipe-1',
      });
      prisma.calendarEntry.update.mockResolvedValue(entryWithRecipes);
      warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    });

    afterEach(() => {
      warn.mockRestore();
    });

    it('rend 0,2 kg (et non 200) à un stock passé de g à kg depuis la validation', async () => {
      prisma.calendarEntryConsumption.findMany.mockResolvedValue(
        consumed(200, Unit.G, { defaultUnit: Unit.KG }),
      );
      prisma.stock.findUnique.mockResolvedValue(stockRow(0.3, Unit.KG));

      await service.validate('user-1', 'entry-1', { done: false });

      expect(prisma.stock.update).toHaveBeenCalledWith({
        where: { id: 'stock-1' },
        data: { quantity: 0.5 },
      });
      expect(warn).not.toHaveBeenCalled();
    });

    it('rend 200 g à un stock passé de kg à g (consommation de 0,2 kg)', async () => {
      prisma.calendarEntryConsumption.findMany.mockResolvedValue(
        consumed(0.2, Unit.KG),
      );
      prisma.stock.findUnique.mockResolvedValue(stockRow(300, Unit.G));

      await service.validate('user-1', 'entry-1', { done: false });

      expect(prisma.stock.update).toHaveBeenCalledWith({
        where: { id: 'stock-1' },
        data: { quantity: 500 },
      });
    });

    it("convertit d'une masse vers un volume avec l'équivalence de l'ingrédient", async () => {
      // 30 g la cuillère à soupe de 15 ml : 2 g par ml, donc 150 g = 75 ml.
      prisma.calendarEntryConsumption.findMany.mockResolvedValue(
        consumed(150, Unit.G, {
          defaultUnit: Unit.ML,
          gramsPerTablespoon: 30,
        }),
      );
      prisma.stock.findUnique.mockResolvedValue(stockRow(25, Unit.ML));

      await service.validate('user-1', 'entry-1', { done: false });

      expect(prisma.stock.update).toHaveBeenCalledWith({
        where: { id: 'stock-1' },
        data: { quantity: 100 },
      });
    });

    it("arrondit à trois décimales comme le reste de l'application", async () => {
      prisma.calendarEntryConsumption.findMany.mockResolvedValue(
        consumed(0.2, Unit.G),
      );
      prisma.stock.findUnique.mockResolvedValue(stockRow(0.1, Unit.G));

      await service.validate('user-1', 'entry-1', { done: false });

      // 0,1 + 0,2 vaut 0,30000000000000004 en flottant.
      expect(prisma.stock.update).toHaveBeenCalledWith({
        where: { id: 'stock-1' },
        data: { quantity: 0.3 },
      });
    });

    it("recrée la ligne de stock manquante dans l'unité actuelle de l'ingrédient, quantité convertie", async () => {
      prisma.calendarEntryConsumption.findMany.mockResolvedValue(
        consumed(200, Unit.G, { defaultUnit: Unit.KG }),
      );
      prisma.stock.findUnique.mockResolvedValue(null);

      await service.validate('user-1', 'entry-1', { done: false });

      expect(prisma.stock.create).toHaveBeenCalledWith({
        data: {
          userId: 'user-1',
          ingredientId: 'ingredient-1',
          quantity: 0.2,
          unit: Unit.KG,
        },
      });
      expect(prisma.stock.update).not.toHaveBeenCalled();
    });

    it("recrée la ligne manquante telle quelle quand l'unité n'a pas changé", async () => {
      prisma.calendarEntryConsumption.findMany.mockResolvedValue(
        consumed(200, Unit.G),
      );
      prisma.stock.findUnique.mockResolvedValue(null);

      await service.validate('user-1', 'entry-1', { done: false });

      expect(prisma.stock.create).toHaveBeenCalledWith({
        data: {
          userId: 'user-1',
          ingredientId: 'ingredient-1',
          quantity: 200,
          unit: Unit.G,
        },
      });
    });

    it('ne rend rien et avertit quand les unités sont incompatibles (stock existant), sans erreur', async () => {
      prisma.calendarEntryConsumption.findMany.mockResolvedValue(
        consumed(200, Unit.G),
      );
      prisma.stock.findUnique.mockResolvedValue(stockRow(3, Unit.PIECE));

      await expect(
        service.validate('user-1', 'entry-1', { done: false }),
      ).resolves.toBe(entryWithRecipes);

      expect(prisma.stock.update).not.toHaveBeenCalled();
      expect(prisma.stock.create).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain('Unités incompatibles');
      expect(message).not.toContain('user-1');
      expect(prisma.calendarEntryConsumption.deleteMany).toHaveBeenCalled();
    });

    it("recrée la ligne dans l'unité de la consommation, avec un avertissement, quand l'unité actuelle de l'ingrédient est incompatible (stock absent)", async () => {
      prisma.calendarEntryConsumption.findMany.mockResolvedValue(
        consumed(200, Unit.G, { defaultUnit: Unit.PIECE }),
      );
      prisma.stock.findUnique.mockResolvedValue(null);

      await expect(
        service.validate('user-1', 'entry-1', { done: false }),
      ).resolves.toBe(entryWithRecipes);

      // Rien n'est perdu : l'historique est effacé, la quantité revient telle quelle.
      expect(prisma.stock.create).toHaveBeenCalledWith({
        data: {
          userId: 'user-1',
          ingredientId: 'ingredient-1',
          quantity: 200,
          unit: Unit.G,
        },
      });
      expect(prisma.stock.update).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
      const message = String(warn.mock.calls[0][0]);
      expect(message).toContain('Unités incompatibles');
      expect(message).not.toContain('user-1');
    });

    it("n'écrit rien et avertit quand la quantité convertie s'arrondit à zéro", async () => {
      prisma.calendarEntryConsumption.findMany.mockResolvedValue(
        consumed(0.4, Unit.G),
      );
      prisma.stock.findUnique.mockResolvedValue(stockRow(1, Unit.KG));

      await service.validate('user-1', 'entry-1', { done: false });

      expect(prisma.stock.update).not.toHaveBeenCalled();
      expect(prisma.stock.create).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it("n'écrit rien et avertit quand une équivalence minuscule rend le résultat infini", async () => {
      // Masse vers volume : 1e10 g divisés par 1e-300 g/ml dépassent le plus
      // grand nombre représentable.
      prisma.calendarEntryConsumption.findMany.mockResolvedValue(
        consumed(1e10, Unit.G, {
          defaultUnit: Unit.ML,
          gramsPerTablespoon: 1e-300,
        }),
      );
      prisma.stock.findUnique.mockResolvedValue(stockRow(25, Unit.ML));

      await expect(
        service.validate('user-1', 'entry-1', { done: false }),
      ).resolves.toBe(entryWithRecipes);

      expect(prisma.stock.update).not.toHaveBeenCalled();
      expect(prisma.stock.create).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it("n'écrit rien et avertit quand une quantité énorme rend le résultat infini (stock absent)", async () => {
      prisma.calendarEntryConsumption.findMany.mockResolvedValue(
        consumed(Number.MAX_VALUE, Unit.KG),
      );
      prisma.stock.findUnique.mockResolvedValue(null);

      await expect(
        service.validate('user-1', 'entry-1', { done: false }),
      ).resolves.toBe(entryWithRecipes);

      expect(prisma.stock.update).not.toHaveBeenCalled();
      expect(prisma.stock.create).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(1);
    });

    it('restitue dans la bonne unité en revalidant avec une autre recette (moveStock)', async () => {
      prisma.calendarEntryConsumption.findMany.mockResolvedValue(
        consumed(200, Unit.G, { defaultUnit: Unit.KG }),
      );
      prisma.recipeIngredient.findMany.mockResolvedValue([
        {
          ingredientId: 'ingredient-1',
          quantity: 100,
          unit: Unit.G,
          ingredient: { ...flour, defaultUnit: Unit.KG },
        },
      ]);
      // Première lecture : restitution ; seconde : consommation de la nouvelle
      // recette, sur le stock déjà restitué.
      prisma.stock.findUnique
        .mockResolvedValueOnce(stockRow(0.3, Unit.KG))
        .mockResolvedValueOnce(stockRow(0.5, Unit.KG));

      await service.validate('user-1', 'entry-1', {
        done: true,
        actualRecipeId: 'recipe-2',
      });

      expect(prisma.stock.update).toHaveBeenNthCalledWith(1, {
        where: { id: 'stock-1' },
        data: { quantity: 0.5 },
      });
      const second = prisma.stock.update.mock.calls[1] as [
        { data: { quantity: number } },
      ];
      expect(second[0].data.quantity).toBeCloseTo(0.4, 10);
      expect(prisma.calendarEntryConsumption.upsert).toHaveBeenCalledWith(
        expect.objectContaining({
          create: {
            calendarEntryId: 'entry-1',
            ingredientId: 'ingredient-1',
            quantity: 0.1,
            unit: Unit.KG,
          },
        }),
      );
    });
  });
});
