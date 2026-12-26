import { Test, TestingModule } from '@nestjs/testing';
import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { MealSlot, Prisma, Unit } from '@prisma/client';
import { PrismaService } from '../../prisma/services/prisma.service';
import { EmailService } from '../../email/services/email.service';
import { RecipesService } from '../../recipes/services/recipes.service';
import {
  ACCESS_DENIED_MESSAGE,
  CONCURRENT_OPERATION_MESSAGE,
} from '../../common/messages';
import { CalendarService } from './calendar.service';

describe('CalendarService', () => {
  let service: CalendarService;
  let emailService: { sendInsufficientStockEmail: jest.Mock };
  let recipesService: { ensureOwnedRecipe: jest.Mock };
  let prisma: {
    calendarEntry: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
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
      upsert: jest.Mock;
      delete: jest.Mock;
    };
    user: { findUnique: jest.Mock };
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

  beforeEach(async () => {
    prisma = {
      calendarEntry: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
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
        upsert: jest.fn().mockResolvedValue({}),
        delete: jest.fn().mockResolvedValue({}),
      },
      user: { findUnique: jest.fn().mockResolvedValue(null) },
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
        { provide: EmailService, useValue: emailService },
        { provide: RecipesService, useValue: recipesService },
      ],
    }).compile();

    service = module.get<CalendarService>(CalendarService);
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
      },
    ]);

    await service.validate('user-1', 'entry-1', { done: false });

    expect(prisma.stock.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId_ingredientId: {
            userId: 'user-1',
            ingredientId: 'ingredient-1',
          },
        },
        update: { quantity: { increment: 200 } },
      }),
    );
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
      expect(prisma.stock.upsert).not.toHaveBeenCalled();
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
      expect(prisma.stock.upsert).not.toHaveBeenCalled();
      expect(prisma.stock.update).not.toHaveBeenCalled();
    });

    it('restitue chaque consommation lue après le verrou, une seule fois', async () => {
      prisma.calendarEntryConsumption.findMany.mockResolvedValue([
        { ingredientId: 'ingredient-1', quantity: 200, unit: Unit.G },
      ]);

      await service.validate('user-1', 'entry-1', { done: false });

      expect(prisma.stock.upsert).toHaveBeenCalledTimes(1);
      expect(prisma.stock.upsert).toHaveBeenCalledWith(
        expect.objectContaining({ update: { quantity: { increment: 200 } } }),
      );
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
      expect(prisma.stock.upsert).not.toHaveBeenCalled();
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
        prisma.stock.upsert.mockImplementation((args: StockArgs) => {
          accesses.push(
            `restitue ${args.where.userId_ingredientId.ingredientId}`,
          );
          return Promise.resolve({});
        });
        prisma.stock.findUnique.mockImplementation((args: StockArgs) => {
          accesses.push(
            `consomme ${args.where.userId_ingredientId.ingredientId}`,
          );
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

        expect(accesses).toEqual([
          'restitue ing-a',
          'consomme ing-a',
          'consomme ing-b',
          'restitue ing-c',
          'consomme ing-d',
        ]);
      });

      it('dévalide en restituant par identifiant croissant', async () => {
        prisma.calendarEntryConsumption.findMany.mockResolvedValue([
          consumption('ing-b'),
          consumption('ing-a'),
          consumption('ing-c'),
        ]);

        await service.validate('user-1', 'entry-1', { done: false });

        expect(accesses).toEqual([
          'restitue ing-a',
          'restitue ing-b',
          'restitue ing-c',
        ]);
      });

      it('valide en consommant par identifiant croissant', async () => {
        prisma.recipeIngredient.findMany.mockResolvedValue([
          recipeLine('ing-c'),
          recipeLine('ing-a'),
          recipeLine('ing-b'),
        ]);

        await service.validate('user-1', 'entry-1', { done: true });

        expect(accesses).toEqual([
          'consomme ing-a',
          'consomme ing-b',
          'consomme ing-c',
        ]);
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
  });
});
