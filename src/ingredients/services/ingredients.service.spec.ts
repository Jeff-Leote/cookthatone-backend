import {
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, Unit } from '@prisma/client';
import {
  ACCESS_DENIED_MESSAGE,
  CONCURRENT_OPERATION_MESSAGE,
  STOCK_BUSY_MESSAGE,
} from '../../common/messages';
import {
  StockBusyException,
  StockQueueFullException,
} from '../../common/stock-busy.exception';

import { PrismaService } from '../../prisma/services/prisma.service';
import { UserWriteQueue } from '../../common/user-write-queue';
import { IngredientsService } from './ingredients.service';

describe('IngredientsService', () => {
  let service: IngredientsService;
  let queue: UserWriteQueue;
  let prisma: {
    ingredient: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
    };
    recipeIngredient: { findMany: jest.Mock };
    shoppingItem: { findMany: jest.Mock };
    stock: {
      findMany: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
    };
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };

  const ownedIngredient = {
    id: 'ingredient-1',
    userId: 'user-1',
    name: 'Tomate',
    defaultUnit: Unit.PIECE,
  };

  beforeEach(async () => {
    prisma = {
      ingredient: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      recipeIngredient: { findMany: jest.fn().mockResolvedValue([]) },
      shoppingItem: { findMany: jest.fn().mockResolvedValue([]) },
      stock: {
        findMany: jest.fn().mockResolvedValue([]),
        update: jest.fn().mockResolvedValue({}),
        delete: jest.fn().mockResolvedValue({}),
      },
      // Verrou de stock de l'utilisateur (`lockUserStock`).
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation(
      (callback: (tx: typeof prisma) => Promise<unknown>) => callback(prisma),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        IngredientsService,
        { provide: PrismaService, useValue: prisma },
        UserWriteQueue,
      ],
    }).compile();

    service = module.get<IngredientsService>(IngredientsService);
    queue = module.get<UserWriteQueue>(UserWriteQueue);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('lists the ingredients of the given user', async () => {
    prisma.ingredient.findMany.mockResolvedValue([ownedIngredient]);

    const result = await service.findAll('user-1');

    expect(result).toEqual([ownedIngredient]);
    expect(prisma.ingredient.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-1' } }),
    );
  });

  it('creates a new ingredient', async () => {
    prisma.ingredient.create.mockResolvedValue(ownedIngredient);

    const result = await service.create('user-1', {
      name: 'Tomate',
      defaultUnit: Unit.PIECE,
    });

    expect(result).toEqual(ownedIngredient);
  });

  it('throws ConflictException when the ingredient name is already used by this user', async () => {
    prisma.ingredient.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '7.8.0',
      }),
    );

    await expect(
      service.create('user-1', { name: 'Tomate', defaultUnit: Unit.PIECE }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('removes an owned ingredient', async () => {
    prisma.ingredient.findUnique.mockResolvedValue(ownedIngredient);
    prisma.ingredient.delete.mockResolvedValue(ownedIngredient);

    await service.remove('user-1', 'ingredient-1');

    expect(prisma.ingredient.delete).toHaveBeenCalledWith({
      where: { id: 'ingredient-1' },
    });
  });

  it('throws ForbiddenException when the ingredient belongs to another user', async () => {
    prisma.ingredient.findUnique.mockResolvedValue({
      ...ownedIngredient,
      userId: 'someone-else',
    });

    const attempt = service.remove('user-1', 'ingredient-1');

    await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
    await expect(attempt).rejects.toThrow(ACCESS_DENIED_MESSAGE);
    expect(prisma.ingredient.delete).not.toHaveBeenCalled();
  });

  it('renvoie 404 (et non 500) quand l’ingrédient est supprimé entre le contrôle et l’écriture (P2025)', async () => {
    prisma.ingredient.findUnique.mockResolvedValue(ownedIngredient);
    prisma.ingredient.delete.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Record not found', {
        code: 'P2025',
        clientVersion: '7.8.0',
      }),
    );

    const attempt = service.remove('user-1', 'ingredient-1');

    await expect(attempt).rejects.toBeInstanceOf(NotFoundException);
    await expect(attempt).rejects.toThrow('Ingrédient introuvable');
  });

  it('laisse remonter une autre erreur de base à la suppression', async () => {
    const failure = new Error('connexion perdue');
    prisma.ingredient.findUnique.mockResolvedValue(ownedIngredient);
    prisma.ingredient.delete.mockRejectedValue(failure);

    await expect(service.remove('user-1', 'ingredient-1')).rejects.toBe(
      failure,
    );
  });

  it('throws NotFoundException when removing an unknown ingredient', async () => {
    prisma.ingredient.findUnique.mockResolvedValue(null);

    const attempt = service.remove('user-1', 'inconnu');

    await expect(attempt).rejects.toBeInstanceOf(NotFoundException);
    await expect(attempt).rejects.toThrow('Ingrédient introuvable');
    expect(prisma.ingredient.delete).not.toHaveBeenCalled();
  });

  it('throws ConflictException when the ingredient is still referenced (onDelete: Restrict)', async () => {
    prisma.ingredient.findUnique.mockResolvedValue(ownedIngredient);
    prisma.ingredient.delete.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError(
        'Foreign key constraint failed',
        {
          code: 'P2003',
          clientVersion: '7.8.0',
        },
      ),
    );

    await expect(
      service.remove('user-1', 'ingredient-1'),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  // L'unité d'un ingrédient est modifiable : même famille = stock converti.
  describe('update()', () => {
    it('changes the unit within the same family and converts the stock', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.G,
      });
      prisma.stock.findMany.mockResolvedValue([
        { id: 'stock-1', quantity: 1500, unit: Unit.G },
      ]);
      prisma.ingredient.update.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.KG,
      });

      const result = await service.update('user-1', 'ingredient-1', {
        defaultUnit: Unit.KG,
      });

      expect(result.defaultUnit).toBe(Unit.KG);
      expect(prisma.stock.update).toHaveBeenCalledWith({
        where: { id: 'stock-1' },
        data: { quantity: 1.5, unit: Unit.KG },
      });
      expect(prisma.ingredient.update).toHaveBeenCalledWith({
        where: { id: 'ingredient-1' },
        data: { defaultUnit: Unit.KG },
      });
      expect(prisma.recipeIngredient.findMany).not.toHaveBeenCalled();
    });

    it('removes a stock line that rounds down to zero after conversion', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.G,
      });
      prisma.stock.findMany.mockResolvedValue([
        { id: 'stock-1', quantity: 0.0004, unit: Unit.G },
      ]);
      prisma.ingredient.update.mockResolvedValue({});

      await service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG });

      expect(prisma.stock.delete).toHaveBeenCalledWith({
        where: { id: 'stock-1' },
      });
      expect(prisma.stock.update).not.toHaveBeenCalled();
    });

    it('refuses a change of family while the ingredient is used', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.G,
      });
      prisma.recipeIngredient.findMany.mockResolvedValue([
        { unit: Unit.G, recipe: { title: 'Pâtes Carbo' } },
        { unit: Unit.KG, recipe: { title: 'Pâtes Carbo' } },
      ]);
      prisma.stock.findMany.mockResolvedValue([{ unit: Unit.G }]);

      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.ML }),
      ).rejects.toThrow(
        'il est utilisé (2 ligne(s) de recette « Pâtes Carbo », le stock)',
      );
      expect(prisma.ingredient.update).not.toHaveBeenCalled();
    });

    it('allows a change of family when every usage is already in a compatible unit', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.PIECE,
      });
      prisma.recipeIngredient.findMany.mockResolvedValue([
        { unit: Unit.G, recipe: { title: 'Poulet Toscane' } },
      ]);
      prisma.stock.findMany.mockResolvedValue([
        { id: 'stock-1', quantity: 500, unit: Unit.G },
      ]);
      prisma.ingredient.update.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.G,
      });

      const result = await service.update('user-1', 'ingredient-1', {
        defaultUnit: Unit.G,
      });

      expect(result.defaultUnit).toBe(Unit.G);
      expect(prisma.ingredient.update).toHaveBeenCalledTimes(1);
    });

    it('still refuses when only some usages are compatible', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.PIECE,
      });
      prisma.recipeIngredient.findMany.mockResolvedValue([
        { unit: Unit.G, recipe: { title: 'Poulet Toscane' } },
        { unit: Unit.PIECE, recipe: { title: 'Riz poulet coco' } },
      ]);

      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.G }),
      ).rejects.toThrow('1 ligne(s) de recette « Riz poulet coco »');
    });

    it('allows a change of family when the ingredient is not used', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.G,
      });
      prisma.ingredient.update.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.ML,
      });

      const result = await service.update('user-1', 'ingredient-1', {
        defaultUnit: Unit.ML,
      });

      expect(result.defaultUnit).toBe(Unit.ML);
    });

    it('returns the ingredient untouched when the unit does not change', async () => {
      prisma.ingredient.findUnique.mockResolvedValue(ownedIngredient);

      const result = await service.update('user-1', 'ingredient-1', {
        defaultUnit: ownedIngredient.defaultUnit,
      });

      expect(result).toEqual(ownedIngredient);
      expect(prisma.ingredient.update).not.toHaveBeenCalled();
    });

    it('throws ForbiddenException for an ingredient of another user', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        userId: 'someone-else',
      });

      const attempt = service.update('user-1', 'ingredient-1', {
        defaultUnit: Unit.KG,
      });

      await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
      await expect(attempt).rejects.toThrow(ACCESS_DENIED_MESSAGE);
      expect(prisma.ingredient.update).not.toHaveBeenCalled();
    });
  });

  describe('ensureOwnedIngredient() et ensureOwnedIngredients()', () => {
    const other = {
      ...ownedIngredient,
      id: 'ingredient-2',
      name: 'Secret',
      userId: 'someone-else',
    };
    const second = { ...ownedIngredient, id: 'ingredient-3', name: 'Poivre' };

    it('renvoie l’ingrédient de l’utilisateur, lu par identifiant seul', async () => {
      prisma.ingredient.findUnique.mockResolvedValue(ownedIngredient);

      const result = await service.ensureOwnedIngredient(
        'user-1',
        'ingredient-1',
      );

      expect(result).toBe(ownedIngredient);
      expect(prisma.ingredient.findUnique).toHaveBeenCalledWith({
        where: { id: 'ingredient-1' },
      });
    });

    it('renvoie 404 pour un identifiant inconnu', async () => {
      prisma.ingredient.findUnique.mockResolvedValue(null);

      const attempt = service.ensureOwnedIngredient('user-1', 'inconnu');

      await expect(attempt).rejects.toBeInstanceOf(NotFoundException);
      await expect(attempt).rejects.toThrow('Ingrédient introuvable');
    });

    it('renvoie 403 sans nom ni détail pour l’ingrédient d’un autre utilisateur', async () => {
      prisma.ingredient.findUnique.mockResolvedValue(other);

      const attempt = service.ensureOwnedIngredient('user-1', 'ingredient-2');

      await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
      await expect(attempt).rejects.toThrow(ACCESS_DENIED_MESSAGE);
      await expect(attempt).rejects.not.toThrow(/Secret/);
    });

    it('lit avec le client de la transaction quand il est fourni', async () => {
      const tx = {
        ingredient: {
          findUnique: jest.fn().mockResolvedValue(ownedIngredient),
        },
      };

      await service.ensureOwnedIngredient(
        'user-1',
        'ingredient-1',
        tx as unknown as Prisma.TransactionClient,
      );

      expect(tx.ingredient.findUnique).toHaveBeenCalledTimes(1);
      expect(prisma.ingredient.findUnique).not.toHaveBeenCalled();
    });

    it('contrôle une liste en une seule lecture, doublons ignorés', async () => {
      prisma.ingredient.findMany.mockResolvedValue([ownedIngredient, second]);

      const result = await service.ensureOwnedIngredients('user-1', [
        'ingredient-1',
        'ingredient-3',
        'ingredient-1',
      ]);

      expect(prisma.ingredient.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.ingredient.findMany).toHaveBeenCalledWith({
        where: { id: { in: ['ingredient-1', 'ingredient-3'] } },
      });
      expect([...result.keys()]).toEqual(['ingredient-1', 'ingredient-3']);
    });

    it('ne lit rien pour une liste vide', async () => {
      const result = await service.ensureOwnedIngredients('user-1', []);

      expect(result.size).toBe(0);
      expect(prisma.ingredient.findMany).not.toHaveBeenCalled();
    });

    it('renvoie 404 si un identifiant de la liste est inconnu', async () => {
      prisma.ingredient.findMany.mockResolvedValue([ownedIngredient]);

      await expect(
        service.ensureOwnedIngredients('user-1', ['ingredient-1', 'inconnu']),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('renvoie 403 si un identifiant de la liste appartient à un autre utilisateur', async () => {
      prisma.ingredient.findMany.mockResolvedValue([ownedIngredient, other]);

      const attempt = service.ensureOwnedIngredients('user-1', [
        'ingredient-1',
        'ingredient-2',
      ]);

      await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
      await expect(attempt).rejects.toThrow(ACCESS_DENIED_MESSAGE);
    });

    it('suit l’ordre reçu : le premier identifiant fautif décide de la réponse', async () => {
      prisma.ingredient.findMany.mockResolvedValue([ownedIngredient, other]);

      await expect(
        service.ensureOwnedIngredients('user-1', ['inconnu', 'ingredient-2']),
      ).rejects.toBeInstanceOf(NotFoundException);
      await expect(
        service.ensureOwnedIngredients('user-1', ['ingredient-2', 'inconnu']),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  describe('update() : renommage (#135)', () => {
    const duplicate = () =>
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '7.8.0',
      });

    it('renomme un ingrédient sans toucher au stock ni aux recettes', async () => {
      prisma.ingredient.findUnique.mockResolvedValue(ownedIngredient);
      prisma.ingredient.update.mockResolvedValue({
        ...ownedIngredient,
        name: 'Tomates',
      });

      const result = await service.update('user-1', 'ingredient-1', {
        name: 'Tomates',
      });

      expect(result.name).toBe('Tomates');
      expect(prisma.ingredient.update).toHaveBeenCalledWith({
        where: { id: 'ingredient-1' },
        data: { name: 'Tomates' },
      });
      expect(prisma.stock.findMany).not.toHaveBeenCalled();
      expect(prisma.stock.update).not.toHaveBeenCalled();
      expect(prisma.recipeIngredient.findMany).not.toHaveBeenCalled();
    });

    it('autorise de ne changer que la casse du nom', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        name: 'farine',
      });
      prisma.ingredient.update.mockResolvedValue({
        ...ownedIngredient,
        name: 'Farine',
      });

      const result = await service.update('user-1', 'ingredient-1', {
        name: 'Farine',
      });

      expect(result.name).toBe('Farine');
      expect(prisma.ingredient.update).toHaveBeenCalledWith({
        where: { id: 'ingredient-1' },
        data: { name: 'Farine' },
      });
    });

    it('ne change rien et ne renvoie pas d’erreur pour le même nom', async () => {
      prisma.ingredient.findUnique.mockResolvedValue(ownedIngredient);

      const result = await service.update('user-1', 'ingredient-1', {
        name: ownedIngredient.name,
      });

      expect(result).toEqual(ownedIngredient);
      expect(prisma.ingredient.update).not.toHaveBeenCalled();
    });

    it('renvoie 409 quand le nom est déjà pris par un autre ingrédient', async () => {
      prisma.ingredient.findUnique.mockResolvedValue(ownedIngredient);
      prisma.ingredient.update.mockRejectedValue(duplicate());

      const attempt = service.update('user-1', 'ingredient-1', {
        name: 'Oignon',
      });

      await expect(attempt).rejects.toBeInstanceOf(ConflictException);
      await expect(attempt).rejects.toThrow('Cet ingrédient existe déjà');
    });

    it('renvoie 409 si le nom est pris pendant un changement d’unité', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.G,
      });
      prisma.ingredient.update.mockRejectedValue(duplicate());

      await expect(
        service.update('user-1', 'ingredient-1', {
          name: 'Oignon',
          defaultUnit: Unit.KG,
        }),
      ).rejects.toThrow('Cet ingrédient existe déjà');
    });

    it('renomme et change l’unité ensemble', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.G,
      });
      prisma.ingredient.update.mockResolvedValue({
        ...ownedIngredient,
        name: 'Tomates',
        defaultUnit: Unit.KG,
      });

      await service.update('user-1', 'ingredient-1', {
        name: 'Tomates',
        defaultUnit: Unit.KG,
      });

      expect(prisma.ingredient.update).toHaveBeenCalledWith({
        where: { id: 'ingredient-1' },
        data: { name: 'Tomates', defaultUnit: Unit.KG },
      });
    });

    it('laisse remonter une autre erreur de base sans la déguiser en conflit', async () => {
      prisma.ingredient.findUnique.mockResolvedValue(ownedIngredient);
      const failure = new Error('Connexion perdue');
      prisma.ingredient.update.mockRejectedValue(failure);

      await expect(
        service.update('user-1', 'ingredient-1', { name: 'Tomates' }),
      ).rejects.toBe(failure);
    });

    it('renvoie 404 quand l’ingrédient est supprimé entre la lecture et l’écriture', async () => {
      prisma.ingredient.findUnique.mockResolvedValue(ownedIngredient);
      prisma.ingredient.update.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Record not found', {
          code: 'P2025',
          clientVersion: '7.8.0',
        }),
      );

      const attempt = service.update('user-1', 'ingredient-1', {
        name: 'Tomates',
      });

      await expect(attempt).rejects.toBeInstanceOf(NotFoundException);
      await expect(attempt).rejects.toThrow('Ingrédient introuvable');
    });

    it('refuse de renommer l’ingrédient d’un autre utilisateur (403, rien n’est écrit)', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        userId: 'someone-else',
      });

      const attempt = service.update('user-1', 'ingredient-1', {
        name: 'Tomates',
      });

      await expect(attempt).rejects.toBeInstanceOf(ForbiddenException);
      await expect(attempt).rejects.toThrow(ACCESS_DENIED_MESSAGE);
      await expect(attempt).rejects.not.toThrow(/Tomate/);
      expect(prisma.ingredient.update).not.toHaveBeenCalled();
    });

    it('renvoie 404 pour un ingrédient inconnu', async () => {
      prisma.ingredient.findUnique.mockResolvedValue(null);

      const attempt = service.update('user-1', 'inconnu', { name: 'Tomates' });

      await expect(attempt).rejects.toBeInstanceOf(NotFoundException);
      await expect(attempt).rejects.toThrow('Ingrédient introuvable');
      expect(prisma.ingredient.update).not.toHaveBeenCalled();
    });

    it('renvoie 404 pour un ingrédient inconnu lors d’un changement d’unité, sans verrou', async () => {
      prisma.ingredient.findUnique.mockResolvedValue(null);

      await expect(
        service.update('user-1', 'inconnu', { defaultUnit: Unit.KG }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.ingredient.update).not.toHaveBeenCalled();
    });

    it('garde le nom quand la modification n’en contient pas', async () => {
      prisma.ingredient.findUnique.mockResolvedValue(ownedIngredient);
      prisma.ingredient.update.mockResolvedValue(ownedIngredient);

      await service.update('user-1', 'ingredient-1', {
        gramsPerTablespoon: 12,
      });

      expect(prisma.ingredient.update).toHaveBeenCalledWith({
        where: { id: 'ingredient-1' },
        data: { gramsPerTablespoon: 12 },
      });
    });
  });

  describe('update() avec une équivalence', () => {
    it('converts the stock between weight and volume when the equivalence exists', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.G,
        gramsPerTablespoon: 10,
      });
      prisma.stock.findMany.mockResolvedValue([
        { id: 'stock-1', quantity: 1000, unit: Unit.G },
      ]);
      prisma.ingredient.update.mockResolvedValue({});

      await service.update('user-1', 'ingredient-1', { defaultUnit: Unit.ML });

      // 10 g pour 15 ml : 1000 g = 1500 ml
      expect(prisma.stock.update).toHaveBeenCalledWith({
        where: { id: 'stock-1' },
        data: { quantity: 1500, unit: Unit.ML },
      });
      expect(prisma.recipeIngredient.findMany).not.toHaveBeenCalled();
    });

    it('sets the equivalence and the unit together to allow a change of family', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.G,
        gramsPerTablespoon: null,
      });
      prisma.ingredient.update.mockResolvedValue({});

      await service.update('user-1', 'ingredient-1', {
        defaultUnit: Unit.ML,
        gramsPerTablespoon: 10,
      });

      expect(prisma.ingredient.update).toHaveBeenCalledWith({
        where: { id: 'ingredient-1' },
        data: { defaultUnit: Unit.ML, gramsPerTablespoon: 10 },
      });
    });

    it('only updates the equivalence when the unit does not change', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.G,
        gramsPerTablespoon: null,
      });
      prisma.ingredient.update.mockResolvedValue({});

      await service.update('user-1', 'ingredient-1', {
        gramsPerTablespoon: 12,
      });

      expect(prisma.ingredient.update).toHaveBeenCalledWith({
        where: { id: 'ingredient-1' },
        data: { gramsPerTablespoon: 12 },
      });
      expect(prisma.stock.findMany).not.toHaveBeenCalled();
    });

    it('suggests the equivalence when a weight to volume change is refused', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.G,
        gramsPerTablespoon: null,
      });
      prisma.recipeIngredient.findMany.mockResolvedValue([
        { unit: Unit.G, recipe: { title: 'Gâteau' } },
      ]);

      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.ML }),
      ).rejects.toThrow("Renseigne d'abord l'équivalence");
    });
  });

  describe('findOrCreateManyWithTx() (B#88)', () => {
    const farine = {
      id: 'ing-farine',
      userId: 'user-1',
      name: 'farine',
      defaultUnit: Unit.G,
      gramsPerTablespoon: null,
    };
    let tx: {
      ingredient: { findMany: jest.Mock; createManyAndReturn: jest.Mock };
    };
    const asClient = () =>
      tx as unknown as Parameters<typeof service.findOrCreateManyWithTx>[0];

    beforeEach(() => {
      tx = {
        ingredient: {
          findMany: jest.fn().mockResolvedValue([farine]),
          createManyAndReturn: jest
            .fn()
            .mockImplementation(
              ({ data }: { data: { userId: string; name: string }[] }) =>
                Promise.resolve(
                  data.map((item, i) => ({
                    ...item,
                    id: `new-${i}`,
                    gramsPerTablespoon: null,
                  })),
                ),
            ),
        },
      };
    });

    it('réutilise un ingrédient existant malgré la casse, les accents et le pluriel, sans rien créer', async () => {
      const result = await service.findOrCreateManyWithTx(
        asClient(),
        'user-1',
        [
          { name: 'Farine', defaultUnit: Unit.G },
          { name: 'FARINES', defaultUnit: Unit.KG },
        ],
      );

      expect(result.ingredients).toEqual([farine, farine]);
      expect(result.created).toEqual([]);
      expect(tx.ingredient.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('crée les noms manquants en une fois, avec majuscule initiale, dans l’ordre des demandes', async () => {
      const result = await service.findOrCreateManyWithTx(
        asClient(),
        'user-1',
        [
          { name: 'lait demi-écrémé', defaultUnit: Unit.ML },
          { name: 'Farine', defaultUnit: Unit.G },
          { name: 'œufs', defaultUnit: Unit.PIECE },
        ],
      );

      expect(tx.ingredient.createManyAndReturn).toHaveBeenCalledTimes(1);
      expect(tx.ingredient.createManyAndReturn).toHaveBeenCalledWith({
        data: [
          { userId: 'user-1', name: 'Lait demi-écrémé', defaultUnit: Unit.ML },
          { userId: 'user-1', name: 'Œufs', defaultUnit: Unit.PIECE },
        ],
      });
      expect(result.created.map((i) => i.name)).toEqual([
        'Lait demi-écrémé',
        'Œufs',
      ]);
      expect(result.ingredients.map((i) => i.id)).toEqual([
        'new-0',
        'ing-farine',
        'new-1',
      ]);
    });

    it('crée un nom reçu en forme décomposée dans sa forme composée (NFC) et sans caractère nul (#140)', async () => {
      await service.findOrCreateManyWithTx(asClient(), 'user-1', [
        { name: 'cre\u0300me', defaultUnit: Unit.G },
        { name: 'sa\u0000el', defaultUnit: Unit.G },
      ]);

      expect(tx.ingredient.createManyAndReturn).toHaveBeenCalledWith({
        data: [
          { userId: 'user-1', name: 'Crème', defaultUnit: Unit.G },
          { userId: 'user-1', name: 'Sael', defaultUnit: Unit.G },
        ],
      });
    });

    it('réutilise un ingrédient enregistré en forme composée quand la demande est décomposée (#140)', async () => {
      const creme = { ...farine, id: 'ing-creme', name: 'Crème' };
      tx.ingredient.findMany.mockResolvedValue([creme]);

      const result = await service.findOrCreateManyWithTx(
        asClient(),
        'user-1',
        [{ name: 'Cre\u0300me', defaultUnit: Unit.G }],
      );

      expect(result.ingredients).toEqual([creme]);
      expect(tx.ingredient.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('ne crée qu’un ingrédient pour deux noms qui se rapprochent, avec l’unité de la première ligne', async () => {
      const result = await service.findOrCreateManyWithTx(
        asClient(),
        'user-1',
        [
          { name: 'Œuf', defaultUnit: Unit.PIECE },
          { name: 'oeufs', defaultUnit: Unit.G },
        ],
      );

      expect(tx.ingredient.createManyAndReturn).toHaveBeenCalledWith({
        data: [{ userId: 'user-1', name: 'Œuf', defaultUnit: Unit.PIECE }],
      });
      expect(result.created).toHaveLength(1);
      expect(result.ingredients[0]).toBe(result.ingredients[1]);
    });

    it('ne lit que le catalogue de l’utilisateur demandé', async () => {
      await service.findOrCreateManyWithTx(asClient(), 'user-1', [
        { name: 'Sel', defaultUnit: Unit.G },
      ]);

      expect(tx.ingredient.findMany).toHaveBeenCalledWith({
        where: { userId: 'user-1' },
        orderBy: { name: 'asc' },
      });
      expect(prisma.ingredient.findMany).not.toHaveBeenCalled();
      expect(prisma.ingredient.create).not.toHaveBeenCalled();
    });

    it('laisse remonter la violation d’unicité (création simultanée) à l’appelant', async () => {
      const conflict = new Prisma.PrismaClientKnownRequestError('doublon', {
        code: 'P2002',
        clientVersion: 'test',
      });
      tx.ingredient.createManyAndReturn.mockRejectedValue(conflict);

      await expect(
        service.findOrCreateManyWithTx(asClient(), 'user-1', [
          { name: 'Sel', defaultUnit: Unit.G },
        ]),
      ).rejects.toBe(conflict);
    });
  });

  describe('update() : verrou de stock de l’utilisateur (#142)', () => {
    const prismaError = (code: string) =>
      new Prisma.PrismaClientKnownRequestError('erreur', {
        code,
        clientVersion: '7.8.0',
      });
    const record = (label: string, result: unknown) =>
      jest.fn().mockImplementation(() => {
        journal.push(label);
        return Promise.resolve(result);
      });
    // Journal commun : l'ordre exact des accès pendant la transaction.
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

    beforeEach(() => {
      journal = [];
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.G,
      });
      prisma.$queryRaw = recordSql();
      prisma.stock.findMany = record('lecture du stock', [
        { id: 'stock-1', quantity: 1500, unit: Unit.G },
      ]);
      prisma.stock.update = record('conversion du stock', {});
      prisma.ingredient.update = record('écriture ingrédient', {});
    });

    it('prend le verrou avant de lire le stock à convertir, puis écrit le stock, puis l’ingrédient', async () => {
      await service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG });

      expect(journal).toEqual([
        'délai de verrou',
        'verrou utilisateur',
        'lecture du stock',
        'conversion du stock',
        'écriture ingrédient',
      ]);
      const values = (prisma.$queryRaw.mock.calls[1] as unknown[]).slice(1);
      expect(String(values[0])).toContain('user-1');
    });

    it('ne prend aucun verrou quand le stock n’est pas touché (renommage seul)', async () => {
      await service.update('user-1', 'ingredient-1', { name: 'Tomates' });

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('ne prend aucun verrou pour un ingrédient d’un autre utilisateur (403)', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        userId: 'someone-else',
      });

      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('répond 409 (et non 404 ni 500) quand la ligne de stock a disparu avant sa conversion', async () => {
      prisma.stock.update.mockRejectedValue(prismaError('P2025'));

      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG }),
      ).rejects.toThrow(new ConflictException(CONCURRENT_OPERATION_MESSAGE));
      expect(prisma.ingredient.update).not.toHaveBeenCalled();
    });

    it('répond 409 quand la suppression de la ligne arrondie à zéro la trouve déjà supprimée', async () => {
      prisma.stock.findMany.mockResolvedValue([
        { id: 'stock-1', quantity: 0.0004, unit: Unit.G },
      ]);
      prisma.stock.delete.mockRejectedValue(prismaError('P2025'));

      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG }),
      ).rejects.toThrow(new ConflictException(CONCURRENT_OPERATION_MESSAGE));
    });

    it('un interblocage PostgreSQL pendant la conversion donne un 409', async () => {
      prisma.stock.update.mockRejectedValue(
        Object.assign(new Error('deadlock detected'), {
          name: 'DriverAdapterError',
          cause: { originalCode: '40P01', kind: 'postgres' },
        }),
      );

      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG }),
      ).rejects.toThrow(new ConflictException(CONCURRENT_OPERATION_MESSAGE));
    });

    it('un ingrédient supprimé pendant la transaction reste un 404', async () => {
      prisma.ingredient.update.mockRejectedValue(prismaError('P2025'));

      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG }),
      ).rejects.toThrow(new NotFoundException('Ingrédient introuvable'));
    });

    it('relance telle quelle une autre erreur de base pendant la conversion', async () => {
      const unexpected = prismaError('P2003');
      prisma.stock.update.mockRejectedValue(unexpected);

      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG }),
      ).rejects.toBe(unexpected);
    });
  });

  describe('update() : file des écritures et attente de verrou (#142)', () => {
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
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        defaultUnit: Unit.G,
      });
      prisma.stock.findMany.mockResolvedValue([
        { id: 'stock-1', quantity: 1500, unit: Unit.G },
      ]);
      prisma.ingredient.update.mockResolvedValue({});
    });

    it('un changement d’unité passe par la file de l’utilisateur du jeton, après les contrôles', async () => {
      const run = jest.spyOn(queue, 'run');

      await service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG });

      expect(run).toHaveBeenCalledWith('user-1', expect.any(Function));
      expect(
        prisma.ingredient.findUnique.mock.invocationCallOrder[0],
      ).toBeLessThan(run.mock.invocationCallOrder[0]);
      expect(queue.trackedUsers).toBe(0);
    });

    it('un renommage seul ou un ingrédient refusé (403) n’entrent pas dans la file', async () => {
      const run = jest.spyOn(queue, 'run');
      await service.update('user-1', 'ingredient-1', { name: 'Tomates' });

      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        userId: 'someone-else',
      });
      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(run).not.toHaveBeenCalled();
    });

    it('file pleine : refus immédiat (429) sans transaction ni écriture', async () => {
      jest.spyOn(queue, 'run').mockRejectedValue(new StockQueueFullException());

      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG }),
      ).rejects.toBeInstanceOf(StockQueueFullException);

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.stock.update).not.toHaveBeenCalled();
      expect(prisma.ingredient.update).not.toHaveBeenCalled();
    });

    it.each([
      ['verrou de l’utilisateur (55P03)', lockTimeout],
      ['transaction expirée (P2028)', expired],
    ])(
      '%s : 503 (ni 404 ni 409), rien n’est écrit',
      async (_cause, makeError) => {
        prisma.$queryRaw
          .mockResolvedValueOnce([])
          .mockRejectedValue(makeError());

        const attempt = service.update('user-1', 'ingredient-1', {
          defaultUnit: Unit.KG,
        });

        await expect(attempt).rejects.toBeInstanceOf(StockBusyException);
        await expect(attempt).rejects.toThrow(STOCK_BUSY_MESSAGE);
        expect(prisma.stock.findMany).not.toHaveBeenCalled();
        expect(prisma.stock.update).not.toHaveBeenCalled();
        expect(prisma.ingredient.update).not.toHaveBeenCalled();
      },
    );

    it('attente trop longue pendant la conversion du stock : 503', async () => {
      prisma.stock.update.mockRejectedValue(lockTimeout());

      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG }),
      ).rejects.toBeInstanceOf(StockBusyException);
      expect(prisma.ingredient.update).not.toHaveBeenCalled();
    });

    it('les traductions existantes sont inchangées (ligne disparue : 409, ingrédient supprimé : 404)', async () => {
      prisma.stock.update.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('introuvable', {
          code: 'P2025',
          clientVersion: '7.8.0',
        }),
      );
      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG }),
      ).rejects.toThrow(new ConflictException(CONCURRENT_OPERATION_MESSAGE));

      prisma.ingredient.update.mockRejectedValueOnce(
        new Prisma.PrismaClientKnownRequestError('introuvable', {
          code: 'P2025',
          clientVersion: '7.8.0',
        }),
      );
      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG }),
      ).rejects.toThrow(new NotFoundException('Ingrédient introuvable'));
    });
  });

  // Quasi-doublons (#145) : la règle vient de l'index unique de la base, qui lève
  // la même erreur P2002 qu'un doublon exact. Le service la traduit en 409 sans
  // jamais refaire le contrôle ni laisser passer le détail de la base.
  describe('quasi-doublons (#145)', () => {
    const DB_DETAIL =
      'Key (user_id, ingredient_match_key(name))=(user-1, oeuf) already exists.';
    const nearDuplicate = () =>
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '7.8.0',
        meta: { driverAdapterError: { cause: { detail: DB_DETAIL } } },
      });
    const expectCleanConflict = async (attempt: Promise<unknown>) => {
      const error: unknown = await attempt.catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConflictException);
      const message = JSON.stringify(
        (error as ConflictException).getResponse(),
      );
      expect(message).toContain('Cet ingrédient existe déjà');
      expect(message).not.toContain('match_key');
      expect(message).not.toContain('oeuf');
    };

    it('création : « Œuf » refusé en 409 quand la base y voit « Oeuf », sans détail de la base', async () => {
      prisma.ingredient.create.mockRejectedValue(nearDuplicate());

      await expectCleanConflict(
        service.create('user-1', { name: 'Œuf', defaultUnit: Unit.PIECE }),
      );
      // Le contrôle est celui de la base : le service ne lit pas le catalogue.
      expect(prisma.ingredient.findMany).not.toHaveBeenCalled();
    });

    it('renommage : « Riz » vers « Tomates » refusé en 409 quand « Tomate » existe', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        name: 'Riz',
      });
      prisma.ingredient.update.mockRejectedValue(nearDuplicate());

      await expectCleanConflict(
        service.update('user-1', 'ingredient-1', { name: 'Tomates' }),
      );
    });

    it('renommage avec changement d’unité : 409 sans détail de la base', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        name: 'Riz',
        defaultUnit: Unit.G,
      });
      prisma.ingredient.update.mockRejectedValue(nearDuplicate());

      await expectCleanConflict(
        service.update('user-1', 'ingredient-1', {
          name: 'Tomates',
          defaultUnit: Unit.KG,
        }),
      );
    });

    it('renommage : « Creme » vers « Crème » sur la même ligne est écrit sans erreur', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        name: 'Creme',
      });
      prisma.ingredient.update.mockResolvedValue({
        ...ownedIngredient,
        name: 'Crème',
      });

      const result = await service.update('user-1', 'ingredient-1', {
        name: 'Crème',
      });

      expect(result.name).toBe('Crème');
      expect(prisma.ingredient.update).toHaveBeenCalledWith({
        where: { id: 'ingredient-1' },
        data: { name: 'Crème' },
      });
    });

    it('import : « Œuf » rapproché de « Oeuf » du catalogue, rien n’est créé', async () => {
      const oeuf = {
        id: 'ing-oeuf',
        userId: 'user-1',
        name: 'Oeuf',
        defaultUnit: Unit.PIECE,
        gramsPerTablespoon: null,
      };
      const tx = {
        ingredient: {
          findMany: jest.fn().mockResolvedValue([oeuf]),
          createManyAndReturn: jest.fn(),
        },
      };

      const result = await service.findOrCreateManyWithTx(
        tx as unknown as Parameters<typeof service.findOrCreateManyWithTx>[0],
        'user-1',
        [
          { name: 'Œuf', defaultUnit: Unit.PIECE },
          { name: 'oeufs', defaultUnit: Unit.PIECE },
        ],
      );

      expect(result.ingredients).toEqual([oeuf, oeuf]);
      expect(result.created).toEqual([]);
      expect(tx.ingredient.createManyAndReturn).not.toHaveBeenCalled();
    });

    it('import : la violation de l’index sur un quasi-doublon concurrent remonte telle quelle pour la relance', async () => {
      const conflict = nearDuplicate();
      const tx = {
        ingredient: {
          findMany: jest.fn().mockResolvedValue([]),
          createManyAndReturn: jest.fn().mockRejectedValue(conflict),
        },
      };

      await expect(
        service.findOrCreateManyWithTx(
          tx as unknown as Parameters<typeof service.findOrCreateManyWithTx>[0],
          'user-1',
          [{ name: 'Œuf', defaultUnit: Unit.PIECE }],
        ),
      ).rejects.toBe(conflict);
    });
  });
});
