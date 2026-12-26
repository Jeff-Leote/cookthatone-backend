import { ConflictException, NotFoundException } from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, Unit } from '@prisma/client';
import { PrismaService } from '../../prisma/services/prisma.service';
import { IngredientsService } from './ingredients.service';

describe('IngredientsService', () => {
  let service: IngredientsService;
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
      $transaction: jest.fn(),
    };
    prisma.$transaction.mockImplementation(
      (callback: (tx: typeof prisma) => Promise<unknown>) => callback(prisma),
    );

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        IngredientsService,
        { provide: PrismaService, useValue: prisma },
      ],
    }).compile();

    service = module.get<IngredientsService>(IngredientsService);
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

  it('throws NotFoundException when the ingredient does not belong to the user', async () => {
    prisma.ingredient.findUnique.mockResolvedValue({
      ...ownedIngredient,
      userId: 'someone-else',
    });

    await expect(
      service.remove('user-1', 'ingredient-1'),
    ).rejects.toBeInstanceOf(NotFoundException);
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

    it('throws NotFoundException for an ingredient of another user', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        userId: 'someone-else',
      });

      await expect(
        service.update('user-1', 'ingredient-1', { defaultUnit: Unit.KG }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.ingredient.update).not.toHaveBeenCalled();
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

    it('refuse de renommer l’ingrédient d’un autre utilisateur (404, rien n’est écrit)', async () => {
      prisma.ingredient.findUnique.mockResolvedValue({
        ...ownedIngredient,
        userId: 'someone-else',
      });

      await expect(
        service.update('user-1', 'ingredient-1', { name: 'Tomates' }),
      ).rejects.toBeInstanceOf(NotFoundException);
      expect(prisma.ingredient.update).not.toHaveBeenCalled();
    });

    it('renvoie 404 pour un ingrédient inconnu', async () => {
      prisma.ingredient.findUnique.mockResolvedValue(null);

      await expect(
        service.update('user-1', 'inconnu', { name: 'Tomates' }),
      ).rejects.toBeInstanceOf(NotFoundException);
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
});
