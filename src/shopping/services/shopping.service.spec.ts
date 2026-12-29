import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, Unit } from '@prisma/client';
import {
  CONCURRENT_OPERATION_MESSAGE,
  STOCK_BUSY_MESSAGE,
} from '../../common/messages';
import {
  StockBusyException,
  StockQueueFullException,
} from '../../common/stock-busy.exception';

import { PrismaService } from '../../prisma/services/prisma.service';
import { UserWriteQueue } from '../../common/user-write-queue';
import { ShoppingService } from './shopping.service';

describe('ShoppingService', () => {
  let service: ShoppingService;
  let queue: UserWriteQueue;
  let prisma: {
    shoppingList: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      findFirst: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      updateMany: jest.Mock;
      delete: jest.Mock;
    };
    shoppingItem: {
      findUnique: jest.Mock;
      update: jest.Mock;
      findMany: jest.Mock;
      deleteMany: jest.Mock;
    };
    calendarEntry: { findMany: jest.Mock };
    stock: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      upsert: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
    };
    ingredient: { findMany: jest.Mock };
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };

  const ownedList = {
    id: 'list-1',
    userId: 'user-1',
    periodStart: new Date('2026-07-06'),
    periodEnd: new Date('2026-07-06'),
    validated: false,
  };

  beforeEach(async () => {
    prisma = {
      shoppingList: {
        findMany: jest.fn(),
        findUnique: jest.fn().mockResolvedValue(ownedList),
        findFirst: jest.fn().mockResolvedValue(null),
        create: jest.fn(),
        update: jest.fn(),
        updateMany: jest.fn(),
        delete: jest.fn(),
      },
      shoppingItem: {
        findUnique: jest.fn(),
        update: jest.fn(),
        findMany: jest.fn(),
        deleteMany: jest.fn(),
      },
      calendarEntry: { findMany: jest.fn() },
      stock: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        upsert: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      ingredient: { findMany: jest.fn().mockResolvedValue([]) },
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

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        ShoppingService,
        { provide: PrismaService, useValue: prisma },
        UserWriteQueue,
      ],
    }).compile();

    service = module.get<ShoppingService>(ShoppingService);
    queue = module.get<UserWriteQueue>(UserWriteQueue);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // T15: generate() stock insuffisant pour la periode -> items avec qte manquante
  it('generates items for ingredients the stock does not fully cover', async () => {
    prisma.calendarEntry.findMany.mockResolvedValue([
      {
        plannedDate: new Date('2026-07-06'),
        servings: 2,
        recipe: {
          servings: 2,
          recipeIngredients: [
            { ingredientId: 'ingredient-1', quantity: 500, unit: Unit.G },
          ],
        },
      },
    ]);
    prisma.stock.findMany.mockResolvedValue([
      { ingredientId: 'ingredient-1', quantity: 100, unit: Unit.G },
    ]);
    prisma.ingredient.findMany.mockResolvedValue([
      { id: 'ingredient-1', defaultUnit: Unit.G },
    ]);
    prisma.shoppingList.create.mockImplementation(
      (args: { data: { items?: { create: unknown[] } } }) =>
        Promise.resolve({ ...ownedList, items: args.data.items?.create ?? [] }),
    );

    const result = await service.generate('user-1', {
      periodStart: new Date('2026-07-06'),
      periodEnd: new Date('2026-07-06'),
    });

    expect(result[0].items).toEqual([
      {
        ingredientId: 'ingredient-1',
        quantityNeeded: 500,
        quantityInStock: 100,
        unit: Unit.G,
      },
    ]);
  });

  // T16: generate() stock couvre tous les besoins -> items vide
  it('produces no items when the stock covers every need', async () => {
    prisma.calendarEntry.findMany.mockResolvedValue([
      {
        plannedDate: new Date('2026-07-06'),
        servings: 2,
        recipe: {
          servings: 2,
          recipeIngredients: [
            { ingredientId: 'ingredient-1', quantity: 500, unit: Unit.G },
          ],
        },
      },
    ]);
    prisma.stock.findMany.mockResolvedValue([
      { ingredientId: 'ingredient-1', quantity: 1000, unit: Unit.G },
    ]);
    prisma.ingredient.findMany.mockResolvedValue([
      { id: 'ingredient-1', defaultUnit: Unit.G },
    ]);
    prisma.shoppingList.create.mockImplementation(
      (args: { data: { items?: { create: unknown[] } } }) =>
        Promise.resolve({ ...ownedList, items: args.data.items?.create ?? [] }),
    );

    const result = await service.generate('user-1', {
      periodStart: new Date('2026-07-06'),
      periodEnd: new Date('2026-07-06'),
    });

    expect(result[0].items).toEqual([]);
  });

  // Les portions choisies pour un repas peuvent différer des portions de
  // base de la recette : les quantités nécessaires doivent suivre le ratio.
  it('scales ingredient quantities by the servings chosen for each meal', async () => {
    prisma.calendarEntry.findMany.mockResolvedValue([
      {
        plannedDate: new Date('2026-07-06'),
        servings: 4, // recette prévue pour 2, mais 4 portions demandées
        recipe: {
          servings: 2,
          recipeIngredients: [
            { ingredientId: 'ingredient-1', quantity: 500, unit: Unit.G },
          ],
        },
      },
    ]);
    prisma.stock.findMany.mockResolvedValue([]);
    prisma.ingredient.findMany.mockResolvedValue([
      { id: 'ingredient-1', defaultUnit: Unit.G },
    ]);
    prisma.shoppingList.create.mockImplementation(
      (args: { data: { items?: { create: unknown[] } } }) =>
        Promise.resolve({ ...ownedList, items: args.data.items?.create ?? [] }),
    );

    const result = await service.generate('user-1', {
      periodStart: new Date('2026-07-06'),
      periodEnd: new Date('2026-07-06'),
    });

    // ratio 4/2 = 2 -> 500 devient 1000
    expect(result[0].items).toEqual([
      {
        ingredientId: 'ingredient-1',
        quantityNeeded: 1000,
        quantityInStock: 0,
        unit: Unit.G,
      },
    ]);
  });

  it('throws BadRequestException when periodEnd is before periodStart', async () => {
    await expect(
      service.generate('user-1', {
        periodStart: new Date('2026-07-10'),
        periodEnd: new Date('2026-07-06'),
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.calendarEntry.findMany).not.toHaveBeenCalled();
  });

  // Demande explicite : vérifier que chaque jour de la plage a une recette
  // programmee, sinon erreur nommant le jour manquant.
  it('throws BadRequestException naming the day with no planned recipe', async () => {
    prisma.calendarEntry.findMany.mockResolvedValue([
      {
        plannedDate: new Date('2026-08-08'),
        servings: 2,
        recipe: { servings: 2, recipeIngredients: [] },
      },
      // 9 août absent : aucune entrée pour ce jour
      {
        plannedDate: new Date('2026-08-10'),
        servings: 2,
        recipe: { servings: 2, recipeIngredients: [] },
      },
    ]);

    await expect(
      service.generate('user-1', {
        periodStart: new Date('2026-08-08'),
        periodEnd: new Date('2026-08-10'),
      }),
    ).rejects.toThrow("Le 9 août 2026 n'a pas de recette programmée");
  });

  // generate() replaces the existing (unvalidated) list for the exact same
  // period instead of creating a second one.
  it('replaces the items of an existing unvalidated list for the same exact period', async () => {
    prisma.shoppingList.findFirst
      .mockResolvedValueOnce({ ...ownedList, validated: false }) // exact match
      .mockResolvedValueOnce(null); // no other overlap
    prisma.calendarEntry.findMany.mockResolvedValue([
      {
        plannedDate: new Date('2026-07-06'),
        servings: 2,
        recipe: {
          servings: 2,
          recipeIngredients: [
            { ingredientId: 'ingredient-1', quantity: 500, unit: Unit.G },
          ],
        },
      },
    ]);
    prisma.stock.findMany.mockResolvedValue([]);
    prisma.ingredient.findMany.mockResolvedValue([
      { id: 'ingredient-1', defaultUnit: Unit.G },
    ]);
    prisma.shoppingItem.deleteMany.mockResolvedValue({ count: 0 });
    prisma.shoppingList.updateMany.mockResolvedValue({ count: 1 });
    prisma.shoppingList.update.mockImplementation(
      (args: { data: { items?: { create: unknown[] } } }) =>
        Promise.resolve({ ...ownedList, items: args.data.items?.create ?? [] }),
    );

    await service.generate('user-1', {
      periodStart: new Date('2026-07-06'),
      periodEnd: new Date('2026-07-06'),
    });

    expect(prisma.shoppingItem.deleteMany).toHaveBeenCalledWith({
      where: { listId: 'list-1' },
    });
    expect(prisma.shoppingList.update).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: 'list-1' } }),
    );
    expect(prisma.shoppingList.create).not.toHaveBeenCalled();
  });

  it('throws ConflictException when regenerating an already validated list', async () => {
    prisma.calendarEntry.findMany.mockResolvedValue([
      {
        plannedDate: new Date('2026-07-06'),
        servings: 2,
        recipe: { servings: 2, recipeIngredients: [] },
      },
    ]);
    prisma.shoppingList.findFirst.mockResolvedValueOnce({
      ...ownedList,
      validated: true,
    });

    await expect(
      service.generate('user-1', {
        periodStart: new Date('2026-07-06'),
        periodEnd: new Date('2026-07-06'),
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.shoppingList.create).not.toHaveBeenCalled();
  });

  // Demande explicite : deux listes ne doivent jamais pouvoir couvrir un
  // même jour (double comptage du stock si les deux sont validées).
  it('throws ConflictException when the period overlaps an existing list', async () => {
    prisma.calendarEntry.findMany.mockResolvedValue([
      {
        plannedDate: new Date('2026-08-10'),
        servings: 2,
        recipe: { servings: 2, recipeIngredients: [] },
      },
    ]);
    prisma.shoppingList.findFirst
      .mockResolvedValueOnce(null) // pas de correspondance exacte
      .mockResolvedValueOnce({
        id: 'list-2',
        periodStart: new Date('2026-08-08'),
        periodEnd: new Date('2026-08-15'),
      }); // chevauchement

    await expect(
      service.generate('user-1', {
        periodStart: new Date('2026-08-10'),
        periodEnd: new Date('2026-08-10'),
      }),
    ).rejects.toBeInstanceOf(ConflictException);
    expect(prisma.shoppingList.create).not.toHaveBeenCalled();
  });

  // Unités : l'unité de l'ingrédient est la référence, besoins et stock y sont
  // convertis avant d'être comparés.
  describe('generate() avec des unités différentes', () => {
    const period = {
      periodStart: new Date('2026-07-06'),
      periodEnd: new Date('2026-07-06'),
    };

    function mockWeek(
      stock: { quantity: number; unit: Unit }[],
      ingredientUnit: Unit = Unit.G,
    ) {
      prisma.stock.findMany.mockResolvedValue(
        stock.map((entry) => ({ ingredientId: 'ingredient-1', ...entry })),
      );
      prisma.ingredient.findMany.mockResolvedValue([
        { id: 'ingredient-1', name: 'Farine', defaultUnit: ingredientUnit },
      ]);
      prisma.shoppingList.create.mockImplementation(
        (args: { data: { items?: { create: unknown[] } } }) =>
          Promise.resolve({
            ...ownedList,
            items: args.data.items?.create ?? [],
          }),
      );
    }

    it('compares a stock in kg with a need in g', async () => {
      prisma.calendarEntry.findMany.mockResolvedValue([
        {
          plannedDate: new Date('2026-07-06'),
          servings: 2,
          recipe: {
            servings: 2,
            title: 'Gâteau',
            recipeIngredients: [
              { ingredientId: 'ingredient-1', quantity: 1500, unit: Unit.G },
            ],
          },
        },
      ]);
      mockWeek([{ quantity: 1, unit: Unit.KG }]);

      const result = await service.generate('user-1', period);

      expect(result[0].items).toEqual([
        {
          ingredientId: 'ingredient-1',
          quantityNeeded: 1500,
          quantityInStock: 1000,
          unit: Unit.G,
        },
      ]);
    });

    it('lists nothing when a stock in kg covers a need in g', async () => {
      prisma.calendarEntry.findMany.mockResolvedValue([
        {
          plannedDate: new Date('2026-07-06'),
          servings: 2,
          recipe: {
            servings: 2,
            title: 'Gâteau',
            recipeIngredients: [
              { ingredientId: 'ingredient-1', quantity: 500, unit: Unit.G },
            ],
          },
        },
      ]);
      mockWeek([{ quantity: 1, unit: Unit.KG }]);

      const result = await service.generate('user-1', period);

      expect(result[0].items).toEqual([]);
    });

    it('expresses the need in the ingredient unit when the recipe uses another one', async () => {
      prisma.calendarEntry.findMany.mockResolvedValue([
        {
          plannedDate: new Date('2026-07-06'),
          servings: 2,
          recipe: {
            servings: 2,
            title: 'Gâteau',
            recipeIngredients: [
              {
                ingredientId: 'ingredient-1',
                quantity: 2,
                unit: Unit.CUILLERE_A_SOUPE,
              },
            ],
          },
        },
      ]);
      mockWeek([], Unit.ML);

      const result = await service.generate('user-1', period);

      expect(result[0].items).toEqual([
        {
          ingredientId: 'ingredient-1',
          quantityNeeded: 30,
          quantityInStock: 0,
          unit: Unit.ML,
        },
      ]);
    });

    it('adds the same ingredient used in two units across the period', async () => {
      prisma.calendarEntry.findMany.mockResolvedValue([
        {
          plannedDate: new Date('2026-07-06'),
          servings: 2,
          recipe: {
            servings: 2,
            title: 'Gâteau',
            recipeIngredients: [
              { ingredientId: 'ingredient-1', quantity: 500, unit: Unit.G },
              { ingredientId: 'ingredient-1', quantity: 0.5, unit: Unit.KG },
            ],
          },
        },
      ]);
      mockWeek([]);

      const result = await service.generate('user-1', period);

      expect(result[0].items).toEqual([
        {
          ingredientId: 'ingredient-1',
          quantityNeeded: 1000,
          quantityInStock: 0,
          unit: Unit.G,
        },
      ]);
    });

    it('refuses to add quantities whose units have no equivalent and names the recipe', async () => {
      prisma.calendarEntry.findMany.mockResolvedValue([
        {
          plannedDate: new Date('2026-07-06'),
          servings: 2,
          recipe: {
            servings: 2,
            title: 'Crêpes',
            recipeIngredients: [
              { ingredientId: 'ingredient-1', quantity: 2, unit: Unit.PIECE },
            ],
          },
        },
      ]);
      mockWeek([]);

      await expect(service.generate('user-1', period)).rejects.toThrow(
        '« Farine » est en pièce dans « Crêpes » alors que son unité est g',
      );
      expect(prisma.shoppingList.create).not.toHaveBeenCalled();
    });

    it('refuses a stock whose unit has no equivalent in the ingredient unit', async () => {
      prisma.calendarEntry.findMany.mockResolvedValue([
        {
          plannedDate: new Date('2026-07-06'),
          servings: 2,
          recipe: {
            servings: 2,
            title: 'Gâteau',
            recipeIngredients: [
              { ingredientId: 'ingredient-1', quantity: 500, unit: Unit.G },
            ],
          },
        },
      ]);
      mockWeek([{ quantity: 3, unit: Unit.CL }]);

      await expect(service.generate('user-1', period)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(prisma.shoppingList.create).not.toHaveBeenCalled();
    });
  });

  // Une ligne de stock dans une autre unité compatible (donnée ancienne) est
  // convertie puis normalisée dans l'unité de l'ingrédient.
  it('normalizes an existing stock in another unit when validating a list', async () => {
    prisma.shoppingList.updateMany.mockResolvedValue({ count: 1 });
    prisma.shoppingItem.findMany.mockResolvedValue([
      {
        id: 'item-1',
        listId: 'list-1',
        ingredientId: 'ingredient-1',
        quantityNeeded: 1500,
        quantityInStock: 1000,
        unit: Unit.G,
        checked: true,
      },
    ]);
    prisma.stock.findUnique.mockResolvedValue({
      id: 'stock-1',
      quantity: 1,
      unit: Unit.KG,
    });
    prisma.stock.update.mockResolvedValue({});
    prisma.shoppingItem.update.mockResolvedValue({});

    await service.validate('user-1', 'list-1');

    expect(prisma.stock.update).toHaveBeenCalledWith({
      where: { id: 'stock-1' },
      data: { quantity: 1500, unit: Unit.G },
    });
    expect(prisma.stock.upsert).not.toHaveBeenCalled();
  });

  it('refuses to validate when the existing stock unit has no equivalent', async () => {
    prisma.shoppingList.updateMany.mockResolvedValue({ count: 1 });
    prisma.shoppingItem.findMany.mockResolvedValue([
      {
        id: 'item-1',
        listId: 'list-1',
        ingredientId: 'ingredient-1',
        quantityNeeded: 500,
        quantityInStock: 0,
        unit: Unit.G,
        checked: true,
      },
    ]);
    prisma.stock.findUnique.mockResolvedValue({
      id: 'stock-1',
      quantity: 3,
      unit: Unit.PIECE,
    });

    await expect(service.validate('user-1', 'list-1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.stock.update).not.toHaveBeenCalled();
  });

  it('removes the purchased quantity from a stock stored in another compatible unit', async () => {
    prisma.shoppingList.updateMany.mockResolvedValue({ count: 1 });
    prisma.shoppingItem.findMany.mockResolvedValue([
      {
        id: 'item-1',
        listId: 'list-1',
        ingredientId: 'ingredient-1',
        purchasedQuantity: 500,
        unit: Unit.G,
      },
    ]);
    prisma.stock.findUnique.mockResolvedValue({
      id: 'stock-1',
      quantity: 1.5,
      unit: Unit.KG,
    });
    prisma.stock.update.mockResolvedValue({});
    prisma.shoppingItem.update.mockResolvedValue({});

    await service.unvalidate('user-1', 'list-1');

    expect(prisma.stock.update).toHaveBeenCalledWith({
      where: { id: 'stock-1' },
      data: { quantity: 1000, unit: Unit.G },
    });
  });

  // T17: validate() items coches -> $transaction + stock mis a jour
  it('validates checked items through a transaction and updates the stock', async () => {
    prisma.shoppingList.updateMany.mockResolvedValue({ count: 1 });
    prisma.shoppingItem.findMany.mockResolvedValue([
      {
        id: 'item-1',
        listId: 'list-1',
        ingredientId: 'ingredient-1',
        quantityNeeded: 500,
        quantityInStock: 100,
        unit: Unit.G,
        checked: true,
      },
    ]);
    prisma.stock.upsert.mockResolvedValue({});
    prisma.shoppingItem.update.mockResolvedValue({});

    await service.validate('user-1', 'list-1');

    expect(prisma.stock.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId_ingredientId: {
            userId: 'user-1',
            ingredientId: 'ingredient-1',
          },
        },
        update: { quantity: { increment: 400 } },
      }),
    );
    expect(prisma.shoppingItem.update).toHaveBeenCalledWith({
      where: { id: 'item-1' },
      data: { purchasedQuantity: 400 },
    });
    expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    expect(prisma.shoppingList.updateMany).toHaveBeenCalledWith({
      where: { id: 'list-1', validated: false },
      data: { validated: true },
    });
  });

  it('throws ConflictException when the atomic claim finds the list already validated', async () => {
    prisma.shoppingList.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.validate('user-1', 'list-1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.shoppingItem.findMany).not.toHaveBeenCalled();
    expect(prisma.stock.upsert).not.toHaveBeenCalled();
  });

  // unvalidate() reverses exactly the stock that was added at validation time
  it('reverses the purchased quantity when unvalidating a list', async () => {
    prisma.shoppingList.updateMany.mockResolvedValue({ count: 1 });
    prisma.shoppingItem.findMany.mockResolvedValue([
      {
        id: 'item-1',
        listId: 'list-1',
        ingredientId: 'ingredient-1',
        purchasedQuantity: 400,
        unit: Unit.G,
      },
    ]);
    prisma.stock.findUnique.mockResolvedValue({
      id: 'stock-1',
      userId: 'user-1',
      ingredientId: 'ingredient-1',
      quantity: 400,
      unit: Unit.G,
    });
    prisma.stock.update.mockResolvedValue({});
    prisma.shoppingItem.update.mockResolvedValue({});

    await service.unvalidate('user-1', 'list-1');

    expect(prisma.stock.delete).toHaveBeenCalledWith({
      where: { id: 'stock-1' },
    });
    expect(prisma.stock.update).not.toHaveBeenCalled();
    expect(prisma.shoppingItem.update).toHaveBeenCalledWith({
      where: { id: 'item-1' },
      data: { purchasedQuantity: 0 },
    });
    expect(prisma.shoppingList.updateMany).toHaveBeenCalledWith({
      where: { id: 'list-1', validated: true },
      data: { validated: false },
    });
  });

  it('keeps the remaining stock when unvalidating only removes part of it', async () => {
    prisma.shoppingList.updateMany.mockResolvedValue({ count: 1 });
    prisma.shoppingItem.findMany.mockResolvedValue([
      {
        id: 'item-1',
        listId: 'list-1',
        ingredientId: 'ingredient-1',
        purchasedQuantity: 400,
        unit: Unit.G,
      },
    ]);
    prisma.stock.findUnique.mockResolvedValue({
      id: 'stock-1',
      userId: 'user-1',
      ingredientId: 'ingredient-1',
      quantity: 700,
      unit: Unit.G,
    });
    prisma.stock.update.mockResolvedValue({});
    prisma.shoppingItem.update.mockResolvedValue({});

    await service.unvalidate('user-1', 'list-1');

    expect(prisma.stock.update).toHaveBeenCalledWith({
      where: { id: 'stock-1' },
      data: { quantity: 300, unit: Unit.G },
    });
    expect(prisma.stock.delete).not.toHaveBeenCalled();
  });

  it('throws ConflictException when the atomic claim finds the list not validated', async () => {
    prisma.shoppingList.updateMany.mockResolvedValue({ count: 0 });

    await expect(service.unvalidate('user-1', 'list-1')).rejects.toBeInstanceOf(
      ConflictException,
    );
    expect(prisma.shoppingItem.findMany).not.toHaveBeenCalled();
    expect(prisma.stock.update).not.toHaveBeenCalled();
  });
  // Équivalence de l'ingrédient : les cuillères se comptent en grammes.
  describe('generate() avec une équivalence poids/volume', () => {
    const period = {
      periodStart: new Date('2026-07-06'),
      periodEnd: new Date('2026-07-06'),
    };

    function mockWeek(
      lines: { quantity: number; unit: Unit }[],
      stock: { quantity: number; unit: Unit }[],
      gramsPerTablespoon: number | null,
    ) {
      prisma.calendarEntry.findMany.mockResolvedValue([
        {
          plannedDate: new Date('2026-07-06'),
          servings: 2,
          recipe: {
            servings: 2,
            title: 'Gâteau',
            recipeIngredients: lines.map((line) => ({
              ingredientId: 'ingredient-1',
              ...line,
            })),
          },
        },
      ]);
      prisma.stock.findMany.mockResolvedValue(
        stock.map((entry) => ({ ingredientId: 'ingredient-1', ...entry })),
      );
      prisma.ingredient.findMany.mockResolvedValue([
        {
          id: 'ingredient-1',
          name: 'Farine',
          defaultUnit: Unit.G,
          gramsPerTablespoon,
        },
      ]);
      prisma.shoppingList.create.mockImplementation(
        (args: { data: { items?: { create: unknown[] } } }) =>
          Promise.resolve({
            ...ownedList,
            items: args.data.items?.create ?? [],
          }),
      );
    }

    it('lists nothing when 500 g in stock cover one spoon of the recipe', async () => {
      mockWeek(
        [{ quantity: 1, unit: Unit.CUILLERE_A_SOUPE }],
        [{ quantity: 500, unit: Unit.G }],
        10,
      );

      const result = await service.generate('user-1', period);

      expect(result[0].items).toEqual([]);
    });

    it('adds spoons to the grams of the recipe and compares with the stock', async () => {
      mockWeek(
        [
          { quantity: 600, unit: Unit.G },
          { quantity: 3, unit: Unit.CUILLERE_A_SOUPE },
        ],
        [{ quantity: 500, unit: Unit.G }],
        10,
      );

      const result = await service.generate('user-1', period);

      expect(result[0].items).toEqual([
        {
          ingredientId: 'ingredient-1',
          quantityNeeded: 630,
          quantityInStock: 500,
          unit: Unit.G,
        },
      ]);
    });

    it('counts spoons with the universal fallback (15 g) when the ingredient has no equivalence', async () => {
      mockWeek([{ quantity: 2, unit: Unit.CUILLERE_A_SOUPE }], [], null);

      const result = await service.generate('user-1', period);

      expect(result[0].items).toEqual([
        {
          ingredientId: 'ingredient-1',
          quantityNeeded: 30,
          quantityInStock: 0,
          unit: Unit.G,
        },
      ]);
    });

    it('tells how to link weight and volume when the ingredient has no equivalence', async () => {
      mockWeek([{ quantity: 1, unit: Unit.CL }], [], null);

      await expect(service.generate('user-1', period)).rejects.toThrow(
        "renseigne l'équivalence de l'ingrédient dans le catalogue",
      );
    });
  });

  it('uses the ingredient equivalence to normalize a stock stored in ml when validating', async () => {
    prisma.shoppingList.updateMany.mockResolvedValue({ count: 1 });
    prisma.shoppingItem.findMany.mockResolvedValue([
      {
        id: 'item-1',
        listId: 'list-1',
        ingredientId: 'ingredient-1',
        quantityNeeded: 500,
        quantityInStock: 0,
        unit: Unit.G,
        checked: true,
      },
    ]);
    prisma.ingredient.findMany.mockResolvedValue([
      { id: 'ingredient-1', gramsPerTablespoon: 10 },
    ]);
    prisma.stock.findUnique.mockResolvedValue({
      id: 'stock-1',
      quantity: 15,
      unit: Unit.ML,
    });
    prisma.stock.update.mockResolvedValue({});
    prisma.shoppingItem.update.mockResolvedValue({});

    await service.validate('user-1', 'list-1');

    expect(prisma.stock.update).toHaveBeenCalledWith({
      where: { id: 'stock-1' },
      data: { quantity: 510, unit: Unit.G },
    });
  });
  // Une période de plusieurs semaines donne une liste par semaine.
  describe('generate() sur plusieurs semaines', () => {
    const start = new Date('2026-07-06');
    const end = new Date('2026-07-19');

    function mockTwoWeeks(stockQuantity: number | null) {
      prisma.calendarEntry.findMany.mockResolvedValue(
        Array.from({ length: 14 }, (_, day) => ({
          plannedDate: new Date(start.getTime() + day * 24 * 60 * 60 * 1000),
          servings: 2,
          recipe: {
            servings: 2,
            title: 'Gâteau',
            recipeIngredients: [
              { ingredientId: 'ingredient-1', quantity: 100, unit: Unit.G },
            ],
          },
        })),
      );
      prisma.stock.findMany.mockResolvedValue(
        stockQuantity === null
          ? []
          : [
              {
                ingredientId: 'ingredient-1',
                quantity: stockQuantity,
                unit: Unit.G,
              },
            ],
      );
      prisma.ingredient.findMany.mockResolvedValue([
        { id: 'ingredient-1', name: 'Farine', defaultUnit: Unit.G },
      ]);
      prisma.shoppingList.create.mockImplementation(
        (args: {
          data: {
            periodStart: Date;
            periodEnd: Date;
            items?: { create: unknown[] };
          };
        }) =>
          Promise.resolve({
            ...ownedList,
            periodStart: args.data.periodStart,
            periodEnd: args.data.periodEnd,
            items: args.data.items?.create ?? [],
          }),
      );
    }

    it('creates one list per week for a period over two weeks', async () => {
      mockTwoWeeks(null);

      const result = await service.generate('user-1', {
        periodStart: start,
        periodEnd: end,
      });

      expect(result).toHaveLength(2);
      expect(
        result.map((list) => [
          list.periodStart.toISOString().slice(0, 10),
          list.periodEnd.toISOString().slice(0, 10),
        ]),
      ).toEqual([
        ['2026-07-06', '2026-07-12'],
        ['2026-07-13', '2026-07-19'],
      ]);
      expect(result[0].items).toEqual([
        {
          ingredientId: 'ingredient-1',
          quantityNeeded: 700,
          quantityInStock: 0,
          unit: Unit.G,
        },
      ]);
      expect(result[1].items).toHaveLength(1);
    });

    it('uses the stock for the first week before the next ones', async () => {
      mockTwoWeeks(1000);

      const result = await service.generate('user-1', {
        periodStart: start,
        periodEnd: end,
      });

      // semaine 1 : 700 g couverts par 1000 g ; il reste 300 g pour la semaine 2
      expect(result[0].items).toEqual([]);
      expect(result[1].items).toEqual([
        {
          ingredientId: 'ingredient-1',
          quantityNeeded: 700,
          quantityInStock: 300,
          unit: Unit.G,
        },
      ]);
    });

    it('replaces a not validated list that covers the whole period', async () => {
      mockTwoWeeks(null);
      prisma.shoppingList.findFirst.mockImplementation(
        (args: { where: { periodStart?: unknown; periodEnd?: unknown } }) => {
          const { periodStart, periodEnd } = args.where;
          const isWholePeriod =
            periodStart instanceof Date &&
            periodEnd instanceof Date &&
            periodStart.getTime() === start.getTime() &&
            periodEnd.getTime() === end.getTime();
          return Promise.resolve(
            isWholePeriod ? { ...ownedList, id: 'legacy-list' } : null,
          );
        },
      );
      prisma.shoppingItem.deleteMany.mockResolvedValue({ count: 0 });
      prisma.shoppingList.updateMany.mockResolvedValue({ count: 1 });
      prisma.shoppingList.delete.mockResolvedValue({});

      const result = await service.generate('user-1', {
        periodStart: start,
        periodEnd: end,
      });

      expect(prisma.shoppingList.delete).toHaveBeenCalledWith({
        where: { id: 'legacy-list' },
      });
      expect(result).toHaveLength(2);
    });

    it('refuses to regenerate when a week is already validated and creates nothing', async () => {
      mockTwoWeeks(null);
      prisma.shoppingList.findFirst.mockImplementation(
        (args: { where: { periodStart?: unknown } }) =>
          Promise.resolve(
            args.where.periodStart instanceof Date &&
              args.where.periodStart.getTime() ===
                new Date('2026-07-13').getTime()
              ? { ...ownedList, id: 'list-w2', validated: true }
              : null,
          ),
      );

      await expect(
        service.generate('user-1', { periodStart: start, periodEnd: end }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(prisma.shoppingList.create).not.toHaveBeenCalled();
    });
  });

  describe('generate() : données de l’utilisateur seulement', () => {
    const period = {
      periodStart: new Date('2026-07-06'),
      periodEnd: new Date('2026-07-06'),
    };
    const entry = {
      plannedDate: new Date('2026-07-06'),
      servings: 2,
      recipe: {
        title: 'Recette',
        servings: 2,
        recipeIngredients: [
          { ingredientId: 'ingredient-1', quantity: 500, unit: Unit.G },
        ],
      },
    };

    it('ne lit que les entrées dont la recette est à l’utilisateur et ses ingrédients', async () => {
      prisma.calendarEntry.findMany.mockResolvedValue([entry]);
      prisma.stock.findMany.mockResolvedValue([]);
      prisma.ingredient.findMany.mockResolvedValue([
        { id: 'ingredient-1', name: 'Farine', defaultUnit: Unit.G },
      ]);
      prisma.shoppingList.create.mockImplementation(
        (args: { data: { items?: { create: unknown[] } } }) =>
          Promise.resolve({
            ...ownedList,
            items: args.data.items?.create ?? [],
          }),
      );

      const result = await service.generate('user-1', period);

      expect(result[0].items).toHaveLength(1);
      expect(prisma.calendarEntry.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({
            userId: 'user-1',
            recipe: { userId: 'user-1' },
          }) as unknown,
        }),
      );
      expect(prisma.ingredient.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['ingredient-1'] }, userId: 'user-1' },
      });
    });

    it('refuse en 404 un ingrédient absent du catalogue, sans écriture ni nom dans le message', async () => {
      prisma.calendarEntry.findMany.mockResolvedValue([entry]);
      prisma.stock.findMany.mockResolvedValue([]);
      prisma.ingredient.findMany.mockResolvedValue([]);

      const error = await service
        .generate('user-1', period)
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(NotFoundException);
      expect((error as NotFoundException).message).toBe(
        'Ingrédient introuvable',
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.shoppingList.create).not.toHaveBeenCalled();
    });
  });

  // Régénérer une liste existante prend ses verrous dans le même ordre que
  // validate() et unvalidate() : la liste d'abord, puis ses articles (#148).
  describe('generate() : régénération et validation simultanées (#148)', () => {
    const period = {
      periodStart: new Date('2026-07-06'),
      periodEnd: new Date('2026-07-06'),
    };
    const entry = {
      plannedDate: new Date('2026-07-06'),
      servings: 2,
      recipe: {
        title: 'Recette',
        servings: 2,
        recipeIngredients: [
          { ingredientId: 'ingredient-1', quantity: 500, unit: Unit.G },
        ],
      },
    };
    const VALIDATED_MESSAGE =
      'Cette liste de courses est déjà validée, dévalidez-la avant de la régénérer';
    const lockTimeout = () =>
      Object.assign(new Error('canceling statement due to lock timeout'), {
        name: 'DriverAdapterError',
        cause: { originalCode: '55P03', kind: 'postgres' },
      });
    const deadlock = () =>
      Object.assign(new Error('deadlock detected'), {
        name: 'DriverAdapterError',
        cause: { originalCode: '40P01', kind: 'postgres' },
      });
    const prismaError = (code: string) =>
      new Prisma.PrismaClientKnownRequestError('erreur', {
        code,
        clientVersion: '7.8.0',
      });
    const twoWeeksOfEntries = (start: Date) =>
      Array.from({ length: 14 }, (_, day) => ({
        ...entry,
        plannedDate: new Date(start.getTime() + day * 24 * 60 * 60 * 1000),
      }));

    // Journal commun : l'ordre exact des accès de la transaction.
    let journal: string[];

    // Liste existante pour chaque plage exacte « début|fin » (jours ISO) donnée.
    const existingByRange = (lists: Record<string, string>) =>
      prisma.shoppingList.findFirst.mockImplementation(
        (args: {
          where: { id?: unknown; periodStart?: Date; periodEnd?: Date };
        }) => {
          const { id, periodStart, periodEnd } = args.where;
          const key =
            periodStart instanceof Date && periodEnd instanceof Date
              ? `${periodStart.toISOString().slice(0, 10)}|${periodEnd.toISOString().slice(0, 10)}`
              : '';
          return Promise.resolve(
            id || !(key in lists) ? null : { ...ownedList, id: lists[key] },
          );
        },
      );

    beforeEach(() => {
      journal = [];
      prisma.calendarEntry.findMany.mockResolvedValue([entry]);
      prisma.stock.findMany.mockResolvedValue([]);
      prisma.ingredient.findMany.mockResolvedValue([
        { id: 'ingredient-1', name: 'Farine', defaultUnit: Unit.G },
      ]);
      // Une liste non validée existe pour exactement cette période.
      prisma.shoppingList.findFirst.mockImplementation(
        (args: { where: { id?: unknown } }) =>
          Promise.resolve(args.where.id ? null : { ...ownedList }),
      );
      prisma.$queryRaw = jest.fn().mockImplementation((parts: string[]) => {
        journal.push(
          parts.join('?').includes('set_config')
            ? 'délai de verrou'
            : 'verrou utilisateur',
        );
        return Promise.resolve([]);
      });
      prisma.shoppingList.updateMany.mockImplementation(
        (args: { where: { id: string } }) => {
          journal.push(`liste réclamée ${args.where.id}`);
          return Promise.resolve({ count: 1 });
        },
      );
      prisma.shoppingItem.deleteMany.mockImplementation(
        (args: { where: { listId: string } }) => {
          journal.push(`articles supprimés ${args.where.listId}`);
          return Promise.resolve({ count: 1 });
        },
      );
      prisma.shoppingList.update.mockImplementation(
        (args: { where: { id: string } }) => {
          journal.push(`liste mise à jour ${args.where.id}`);
          return Promise.resolve({ ...ownedList, items: [] });
        },
      );
      prisma.shoppingList.delete.mockImplementation(() => {
        journal.push('liste supprimée');
        return Promise.resolve({});
      });
    });

    it('réclame la liste avant de supprimer ses articles, puis la met à jour', async () => {
      await service.generate('user-1', period);

      expect(journal).toEqual([
        'délai de verrou',
        'liste réclamée list-1',
        'articles supprimés list-1',
        'liste mise à jour list-1',
      ]);
      expect(prisma.shoppingList.updateMany).toHaveBeenCalledWith({
        where: { id: 'list-1', userId: 'user-1', validated: false },
        data: { validated: false },
      });
    });

    it('ne prend ni le verrou de stock ni la file d’écritures de stock (il ne fait que lire le stock)', async () => {
      const run = jest.spyOn(queue, 'run');

      await service.generate('user-1', period);

      expect(run).not.toHaveBeenCalled();
      expect(journal).not.toContain('verrou utilisateur');
    });

    it('réclame plusieurs listes dans l’ordre croissant de leur identifiant', async () => {
      const start = new Date('2026-07-06');
      const end = new Date('2026-07-19');
      prisma.calendarEntry.findMany.mockResolvedValue(twoWeeksOfEntries(start));
      // Semaine 1 : « list-b », semaine 2 : « list-a » (ordre inverse des ids).
      existingByRange({
        '2026-07-06|2026-07-12': 'list-b',
        '2026-07-13|2026-07-19': 'list-a',
      });

      await service.generate('user-1', { periodStart: start, periodEnd: end });

      expect(
        journal.filter((line) => line.startsWith('liste réclamée')),
      ).toEqual(['liste réclamée list-a', 'liste réclamée list-b']);
      expect(journal.indexOf('liste réclamée list-b')).toBeLessThan(
        journal.indexOf('articles supprimés list-b'),
      );
    });

    it('réclame la liste d’une ancienne période complète avant de la supprimer', async () => {
      const start = new Date('2026-07-06');
      const end = new Date('2026-07-19');
      prisma.calendarEntry.findMany.mockResolvedValue(twoWeeksOfEntries(start));
      existingByRange({ '2026-07-06|2026-07-19': 'legacy-list' });
      prisma.shoppingList.create.mockResolvedValue({ ...ownedList, items: [] });

      await service.generate('user-1', { periodStart: start, periodEnd: end });

      expect(journal.slice(0, 4)).toEqual([
        'délai de verrou',
        'liste réclamée legacy-list',
        'articles supprimés legacy-list',
        'liste supprimée',
      ]);
    });

    it('liste validée entre la lecture et la transaction : 409 avec le message habituel, rien n’est supprimé', async () => {
      prisma.shoppingList.updateMany.mockResolvedValue({ count: 0 });
      prisma.shoppingList.findUnique.mockResolvedValue({
        ...ownedList,
        validated: true,
      });

      const attempt = service.generate('user-1', period);

      await expect(attempt).rejects.toBeInstanceOf(ConflictException);
      await expect(attempt).rejects.toThrow(VALIDATED_MESSAGE);
      expect(prisma.shoppingItem.deleteMany).not.toHaveBeenCalled();
      expect(prisma.shoppingList.update).not.toHaveBeenCalled();
      expect(prisma.shoppingList.create).not.toHaveBeenCalled();
    });

    it('liste déjà validée à la lecture : même message, aucune transaction', async () => {
      prisma.shoppingList.findFirst.mockResolvedValue({
        ...ownedList,
        validated: true,
      });

      await expect(service.generate('user-1', period)).rejects.toThrow(
        VALIDATED_MESSAGE,
      );
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('liste supprimée entre la lecture et la transaction : 409 lisible, rien n’est écrit', async () => {
      prisma.shoppingList.updateMany.mockResolvedValue({ count: 0 });
      prisma.shoppingList.findUnique.mockResolvedValue(null);

      const attempt = service.generate('user-1', period);

      await expect(attempt).rejects.toBeInstanceOf(ConflictException);
      await expect(attempt).rejects.toThrow(CONCURRENT_OPERATION_MESSAGE);
      expect(prisma.shoppingItem.deleteMany).not.toHaveBeenCalled();
      expect(prisma.shoppingList.create).not.toHaveBeenCalled();
    });

    it.each([
      ['interblocage PostgreSQL (40P01)', deadlock],
      ['conflit d’écriture (P2034)', () => prismaError('P2034')],
      ['ligne disparue (P2025)', () => prismaError('P2025')],
    ])('%s pendant la régénération : 409 lisible', async (_name, makeError) => {
      prisma.shoppingList.update.mockRejectedValue(makeError());

      const attempt = service.generate('user-1', period);

      await expect(attempt).rejects.toBeInstanceOf(ConflictException);
      await expect(attempt).rejects.toThrow(CONCURRENT_OPERATION_MESSAGE);
    });

    it('interblocage pendant la suppression des articles : 409 lisible', async () => {
      prisma.shoppingItem.deleteMany.mockRejectedValue(deadlock());

      await expect(service.generate('user-1', period)).rejects.toThrow(
        new ConflictException(CONCURRENT_OPERATION_MESSAGE),
      );
    });

    it('verrou de la liste non obtenu à temps : 503, rien n’est supprimé', async () => {
      prisma.shoppingList.updateMany.mockRejectedValue(lockTimeout());

      const attempt = service.generate('user-1', period);

      await expect(attempt).rejects.toBeInstanceOf(StockBusyException);
      await expect(attempt).rejects.toThrow(STOCK_BUSY_MESSAGE);
      expect(prisma.shoppingItem.deleteMany).not.toHaveBeenCalled();
    });

    it('transaction expirée (P2028) : 503', async () => {
      prisma.shoppingList.update.mockRejectedValue(prismaError('P2028'));

      await expect(service.generate('user-1', period)).rejects.toBeInstanceOf(
        StockBusyException,
      );
    });

    it('chevauchement détecté par la base : message inchangé', async () => {
      prisma.shoppingList.update.mockRejectedValue(
        new Error('violates exclusion constraint "shopping_lists_no_overlap"'),
      );

      await expect(service.generate('user-1', period)).rejects.toThrow(
        new ConflictException(
          'Cette période chevauche une liste de courses existante',
        ),
      );
    });

    it('ne déguise pas une autre erreur en conflit', async () => {
      const unexpected = new Error('panne');
      prisma.shoppingList.update.mockRejectedValue(unexpected);

      await expect(service.generate('user-1', period)).rejects.toBe(unexpected);
    });

    it('première génération (aucune liste existante) : aucune liste à réclamer', async () => {
      prisma.shoppingList.findFirst.mockResolvedValue(null);
      prisma.shoppingList.create.mockResolvedValue({ ...ownedList, items: [] });

      await service.generate('user-1', period);

      expect(prisma.shoppingList.updateMany).not.toHaveBeenCalled();
      expect(prisma.shoppingList.create).toHaveBeenCalledTimes(1);
    });
  });

  describe('validate() et unvalidate() : demandes simultanées', () => {
    const conflict = () =>
      new Prisma.PrismaClientKnownRequestError('erreur', {
        code: 'P2034',
        clientVersion: '7.8.0',
      });

    it('réclame la liste avant toute lecture ou écriture de stock (validation)', async () => {
      prisma.shoppingList.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.validate('user-1', 'list-1')).rejects.toThrow(
        'Cette liste de courses est déjà validée',
      );

      expect(prisma.shoppingItem.findMany).not.toHaveBeenCalled();
      expect(prisma.stock.upsert).not.toHaveBeenCalled();
      expect(prisma.stock.update).not.toHaveBeenCalled();
    });

    it('réclame la liste avant toute lecture ou écriture de stock (dévalidation)', async () => {
      prisma.shoppingList.updateMany.mockResolvedValue({ count: 0 });

      await expect(service.unvalidate('user-1', 'list-1')).rejects.toThrow(
        "Cette liste de courses n'est pas validée",
      );

      expect(prisma.shoppingItem.findMany).not.toHaveBeenCalled();
      expect(prisma.stock.update).not.toHaveBeenCalled();
      expect(prisma.stock.delete).not.toHaveBeenCalled();
    });

    it("traduit un conflit d'écriture ou un interblocage en 409 à la validation", async () => {
      prisma.shoppingList.updateMany.mockRejectedValue(conflict());

      const attempt = service.validate('user-1', 'list-1');

      await expect(attempt).rejects.toBeInstanceOf(ConflictException);
      await expect(attempt).rejects.toThrow(CONCURRENT_OPERATION_MESSAGE);
    });

    it("traduit un conflit d'écriture ou un interblocage en 409 à la dévalidation", async () => {
      prisma.shoppingList.updateMany.mockResolvedValue({ count: 1 });
      prisma.shoppingItem.findMany.mockRejectedValue(conflict());

      await expect(
        service.unvalidate('user-1', 'list-1'),
      ).rejects.toBeInstanceOf(ConflictException);
    });

    it('ne déguise pas une autre erreur en conflit', async () => {
      const unexpected = new Error('panne');
      prisma.shoppingList.updateMany.mockRejectedValue(unexpected);

      await expect(service.validate('user-1', 'list-1')).rejects.toBe(
        unexpected,
      );
    });

    it("traduit un interblocage PostgreSQL (erreur de l'adaptateur sans code Prisma) en 409", async () => {
      prisma.shoppingList.updateMany.mockRejectedValue(
        Object.assign(new Error('deadlock detected'), {
          name: 'DriverAdapterError',
          cause: { originalCode: '40P01', kind: 'postgres' },
        }),
      );

      await expect(service.validate('user-1', 'list-1')).rejects.toThrow(
        new ConflictException(CONCURRENT_OPERATION_MESSAGE),
      );
    });

    type StockArgs = {
      where: { userId_ingredientId: { ingredientId: string } };
    };
    const purchased = (ingredientId: string) => ({
      id: `item-${ingredientId}`,
      listId: 'list-1',
      ingredientId,
      quantityNeeded: 500,
      quantityInStock: 100,
      purchasedQuantity: 400,
      unit: Unit.G,
      checked: true,
    });

    it('valide en touchant le stock par identifiant d’ingrédient croissant', async () => {
      prisma.shoppingList.updateMany.mockResolvedValue({ count: 1 });
      prisma.shoppingItem.findMany.mockResolvedValue([
        purchased('ing-c'),
        purchased('ing-a'),
        purchased('ing-b'),
      ]);
      const touched: string[] = [];
      prisma.stock.findUnique.mockImplementation((args: StockArgs) => {
        touched.push(args.where.userId_ingredientId.ingredientId);
        return Promise.resolve(null);
      });
      prisma.stock.upsert.mockResolvedValue({});
      prisma.shoppingItem.update.mockResolvedValue({});

      await service.validate('user-1', 'list-1');

      expect(touched).toEqual(['ing-a', 'ing-b', 'ing-c']);
    });

    it('dévalide en touchant le stock par identifiant d’ingrédient croissant', async () => {
      prisma.shoppingList.updateMany.mockResolvedValue({ count: 1 });
      prisma.shoppingItem.findMany.mockResolvedValue([
        purchased('ing-b'),
        purchased('ing-c'),
        purchased('ing-a'),
      ]);
      const touched: string[] = [];
      prisma.stock.findUnique.mockImplementation((args: StockArgs) => {
        touched.push(args.where.userId_ingredientId.ingredientId);
        return Promise.resolve(null);
      });
      prisma.shoppingItem.update.mockResolvedValue({});

      await service.unvalidate('user-1', 'list-1');

      expect(touched).toEqual(['ing-a', 'ing-b', 'ing-c']);
    });

    describe('ligne de stock disparue entre la lecture et l’écriture', () => {
      const gone = () =>
        new Prisma.PrismaClientKnownRequestError('introuvable', {
          code: 'P2025',
          clientVersion: '7.8.0',
        });

      beforeEach(() => {
        prisma.shoppingList.updateMany.mockResolvedValue({ count: 1 });
        prisma.shoppingItem.findMany.mockResolvedValue([purchased('ing-a')]);
      });

      it('répond 409 (et non 500) à la dévalidation quand la mise à jour trouve la ligne supprimée', async () => {
        prisma.stock.findUnique.mockResolvedValue({
          id: 'stock-a',
          ingredientId: 'ing-a',
          quantity: 900,
          unit: Unit.G,
        });
        prisma.stock.update.mockRejectedValue(gone());

        await expect(service.unvalidate('user-1', 'list-1')).rejects.toThrow(
          new ConflictException(CONCURRENT_OPERATION_MESSAGE),
        );
        expect(prisma.shoppingItem.update).not.toHaveBeenCalled();
      });

      it('répond 409 (et non 500) à la dévalidation quand la suppression trouve la ligne déjà supprimée', async () => {
        prisma.stock.findUnique.mockResolvedValue({
          id: 'stock-a',
          ingredientId: 'ing-a',
          quantity: 400,
          unit: Unit.G,
        });
        prisma.stock.delete.mockRejectedValue(gone());

        await expect(service.unvalidate('user-1', 'list-1')).rejects.toThrow(
          new ConflictException(CONCURRENT_OPERATION_MESSAGE),
        );
      });

      it('répond 409 (et non 500) à la validation quand la ligne de stock a disparu avant sa mise à jour', async () => {
        prisma.stock.findUnique.mockResolvedValue({
          id: 'stock-a',
          ingredientId: 'ing-a',
          quantity: 50,
          unit: Unit.KG,
        });
        prisma.stock.update.mockRejectedValue(gone());

        await expect(service.validate('user-1', 'list-1')).rejects.toThrow(
          new ConflictException(CONCURRENT_OPERATION_MESSAGE),
        );
      });
    });

    describe('verrou de stock de l’utilisateur (#142)', () => {
      // Journal commun : l'ordre exact des accès, du verrou de la liste aux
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
      const stockOf = (args: StockArgs) =>
        `stock ${args.where.userId_ingredientId.ingredientId}`;

      beforeEach(() => {
        journal = [];
        prisma.shoppingList.updateMany = record('liste réclamée', {
          count: 1,
        });
        prisma.$queryRaw = recordSql();
        prisma.shoppingItem.findMany = record('lecture des lignes', [
          purchased('ing-b'),
          purchased('ing-a'),
        ]);
        prisma.shoppingItem.update.mockResolvedValue({});
        prisma.stock.findUnique.mockImplementation((args: StockArgs) => {
          journal.push(stockOf(args));
          return Promise.resolve(null);
        });
        prisma.stock.upsert.mockResolvedValue({});
      });

      it('validation : liste réclamée, puis verrou utilisateur, puis lignes de stock triées', async () => {
        await service.validate('user-1', 'list-1');

        expect(journal).toEqual([
          'délai de verrou',
          'liste réclamée',
          'verrou utilisateur',
          'lecture des lignes',
          'stock ing-a',
          'stock ing-b',
        ]);
        expect(
          journal.filter((label) => label === 'verrou utilisateur'),
        ).toHaveLength(1);
      });

      it('dévalidation : liste réclamée, puis verrou utilisateur, puis lignes de stock triées', async () => {
        await service.unvalidate('user-1', 'list-1');

        expect(journal).toEqual([
          'délai de verrou',
          'liste réclamée',
          'verrou utilisateur',
          'lecture des lignes',
          'stock ing-a',
          'stock ing-b',
        ]);
        expect(
          journal.filter((label) => label === 'verrou utilisateur'),
        ).toHaveLength(1);
      });

      it('dérive la clé de l’utilisateur du jeton', async () => {
        await service.validate('user-1', 'list-1');

        const values = (prisma.$queryRaw.mock.calls[1] as unknown[]).slice(1);
        expect(values).toHaveLength(1);
        expect(String(values[0])).toContain('user-1');
      });

      it('ne le prend pas quand la liste est déjà validée (409, validation)', async () => {
        prisma.shoppingList.updateMany.mockResolvedValue({ count: 0 });

        await expect(service.validate('user-1', 'list-1')).rejects.toThrow(
          'Cette liste de courses est déjà validée',
        );

        expect(journal).not.toContain('verrou utilisateur');
      });

      it('ne le prend pas quand la liste n’est pas validée (409, dévalidation)', async () => {
        prisma.shoppingList.updateMany.mockResolvedValue({ count: 0 });

        await expect(service.unvalidate('user-1', 'list-1')).rejects.toThrow(
          "Cette liste de courses n'est pas validée",
        );

        expect(journal).not.toContain('verrou utilisateur');
      });

      it('ne le prend pas pour la liste d’un autre utilisateur (403, aucune écriture)', async () => {
        prisma.shoppingList.findUnique.mockResolvedValue({
          ...ownedList,
          userId: 'someone-else',
        });

        await expect(service.validate('user-1', 'list-1')).rejects.toThrow(
          ForbiddenException,
        );
        await expect(service.unvalidate('user-1', 'list-1')).rejects.toThrow(
          ForbiddenException,
        );

        expect(prisma.$queryRaw).not.toHaveBeenCalled();
        expect(prisma.$transaction).not.toHaveBeenCalled();
      });

      it('répond 409 sans toucher au stock si la prise du verrou est annulée par la base', async () => {
        prisma.$queryRaw.mockResolvedValue([]);
        prisma.$queryRaw
          .mockResolvedValueOnce([])
          .mockRejectedValueOnce(conflict());
        prisma.$queryRaw
          .mockResolvedValueOnce([])
          .mockRejectedValueOnce(conflict());

        await expect(service.validate('user-1', 'list-1')).rejects.toThrow(
          new ConflictException(CONCURRENT_OPERATION_MESSAGE),
        );
        await expect(service.unvalidate('user-1', 'list-1')).rejects.toThrow(
          new ConflictException(CONCURRENT_OPERATION_MESSAGE),
        );

        expect(prisma.shoppingItem.findMany).not.toHaveBeenCalled();
        expect(prisma.stock.upsert).not.toHaveBeenCalled();
        expect(prisma.stock.update).not.toHaveBeenCalled();
      });
    });
  });

  describe('validate() et unvalidate() : file des écritures et attente de verrou (#142)', () => {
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

    const list = { id: 'list-1', userId: 'user-1' };
    const operations = [
      ['validation', (userId: string) => service.validate(userId, 'list-1')],
      [
        'dévalidation',
        (userId: string) => service.unvalidate(userId, 'list-1'),
      ],
    ] as const;

    beforeEach(() => {
      prisma.shoppingList.findUnique.mockResolvedValue(list);
      prisma.shoppingList.updateMany.mockResolvedValue({ count: 1 });
      prisma.shoppingItem.findMany.mockResolvedValue([]);
    });

    it.each(operations)(
      '%s : passe par la file de l’utilisateur du jeton après le contrôle d’appartenance',
      async (_name, operate) => {
        const run = jest.spyOn(queue, 'run');

        await operate('user-1');

        expect(run).toHaveBeenCalledWith('user-1', expect.any(Function));
        expect(
          prisma.shoppingList.findUnique.mock.invocationCallOrder[0],
        ).toBeLessThan(run.mock.invocationCallOrder[0]);
        expect(queue.trackedUsers).toBe(0);
      },
    );

    it.each(operations)(
      '%s : liste d’un autre utilisateur (403), la file n’est pas touchée',
      async (_name, operate) => {
        const run = jest.spyOn(queue, 'run');
        prisma.shoppingList.findUnique.mockResolvedValue({
          ...list,
          userId: 'someone-else',
        });

        await expect(operate('user-1')).rejects.toBeInstanceOf(
          ForbiddenException,
        );

        expect(run).not.toHaveBeenCalled();
      },
    );

    it.each(operations)(
      '%s : file pleine, refus immédiat sans transaction ni écriture',
      async (_name, operate) => {
        jest
          .spyOn(queue, 'run')
          .mockRejectedValue(new StockQueueFullException());

        await expect(operate('user-1')).rejects.toBeInstanceOf(
          StockQueueFullException,
        );

        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.shoppingList.updateMany).not.toHaveBeenCalled();
        expect(prisma.stock.upsert).not.toHaveBeenCalled();
      },
    );

    describe.each(operations)(
      '%s : attente de verrou trop longue',
      (_name, operate) => {
        it.each([
          ['verrou de l’utilisateur (55P03)', lockTimeout],
          ['transaction expirée (P2028)', expired],
        ])(
          '%s : 503, aucun article lu, aucun stock écrit',
          async (_cause, makeError) => {
            prisma.$queryRaw
              .mockResolvedValueOnce([])
              .mockRejectedValue(makeError());

            const attempt = operate('user-1');

            await expect(attempt).rejects.toBeInstanceOf(StockBusyException);
            await expect(attempt).rejects.toThrow(STOCK_BUSY_MESSAGE);
            expect(prisma.shoppingItem.findMany).not.toHaveBeenCalled();
            expect(prisma.shoppingItem.update).not.toHaveBeenCalled();
            expect(prisma.stock.upsert).not.toHaveBeenCalled();
            expect(prisma.stock.update).not.toHaveBeenCalled();
            expect(prisma.stock.delete).not.toHaveBeenCalled();
          },
        );

        it('verrou de la liste non obtenu à temps : 503, le stock n’est pas touché', async () => {
          prisma.shoppingList.updateMany.mockRejectedValue(lockTimeout());

          await expect(operate('user-1')).rejects.toBeInstanceOf(
            StockBusyException,
          );

          expect(prisma.$queryRaw).toHaveBeenCalledTimes(1);
          expect(prisma.shoppingItem.findMany).not.toHaveBeenCalled();
        });
      },
    );
  });
});
