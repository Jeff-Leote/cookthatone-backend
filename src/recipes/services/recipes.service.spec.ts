import {
  BadRequestException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, Unit } from '@prisma/client';
import { ACCESS_DENIED_MESSAGE } from '../../common/messages';
import { IngredientsService } from '../../ingredients/services/ingredients.service';
import { PrismaService } from '../../prisma/services/prisma.service';
import { RedisService } from '../../redis/services/redis.service';
import { RecipesService } from './recipes.service';

function ingredientMap<T extends { id: string }>(list: T[]): Map<string, T> {
  return new Map(list.map((item) => [item.id, item]));
}

describe('RecipesService', () => {
  let service: RecipesService;
  let prisma: {
    recipe: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
    };
    recipeIngredient: {
      create: jest.Mock;
      findUnique: jest.Mock;
      update: jest.Mock;
    };
  };
  // Le contrôle d'appartenance est celui d'IngredientsService (testé dans son
  // propre fichier) : ici on vérifie qu'il est appelé et que son refus arrête
  // l'écriture.
  let ingredients: { ensureOwnedIngredients: jest.Mock };
  let redis: {
    getJson: jest.Mock;
    setJson: jest.Mock;
    deleteByPrefix: jest.Mock;
  };

  const ownedRecipe = { id: 'recipe-1', userId: 'user-1', title: 'Tarte' };

  const givenIngredients = <T extends { id: string }>(list: T[]) =>
    ingredients.ensureOwnedIngredients.mockResolvedValue(ingredientMap(list));

  beforeEach(async () => {
    prisma = {
      recipe: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      recipeIngredient: {
        create: jest.fn(),
        findUnique: jest.fn(),
        update: jest.fn(),
      },
    };
    ingredients = {
      // L'unité de l'ingrédient est définitive : les lignes de recette doivent
      // être dans une unité compatible.
      ensureOwnedIngredients: jest
        .fn()
        .mockResolvedValue(
          ingredientMap([
            { id: 'ingredient-1', name: 'Oeuf', defaultUnit: Unit.PIECE },
          ]),
        ),
    };
    redis = {
      getJson: jest.fn().mockResolvedValue(null),
      setJson: jest.fn().mockResolvedValue(undefined),
      deleteByPrefix: jest.fn().mockResolvedValue(undefined),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        RecipesService,
        { provide: PrismaService, useValue: prisma },
        { provide: RedisService, useValue: redis },
        { provide: IngredientsService, useValue: ingredients },
      ],
    }).compile();

    service = module.get<RecipesService>(RecipesService);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  // T06: findAll() userId valide -> tableau de recettes
  it('lists the recipes of the given user', async () => {
    prisma.recipe.findMany.mockResolvedValue([ownedRecipe]);

    const result = await service.findAll('user-1', {});

    expect(result).toEqual([ownedRecipe]);
    expect(prisma.recipe.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-1' } }),
    );
  });

  // T07: findAll() userId + search='carb' -> tableau filtre
  it('filters recipes by search', async () => {
    prisma.recipe.findMany.mockResolvedValue([ownedRecipe]);

    await service.findAll('user-1', { search: 'carb' });

    expect(prisma.recipe.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          userId: 'user-1',
          title: { contains: 'carb', mode: 'insensitive' },
        },
      }),
    );
  });

  // Cache Redis : findAll() sert le résultat en cache sans requêter Prisma
  it('returns the cached result without querying Prisma on a cache hit', async () => {
    redis.getJson.mockResolvedValue([ownedRecipe]);

    const result = await service.findAll('user-1', {});

    expect(result).toEqual([ownedRecipe]);
    expect(prisma.recipe.findMany).not.toHaveBeenCalled();
  });

  // Cache Redis : findAll() écrit le résultat en cache après une requête réelle
  it('caches the result after querying Prisma on a cache miss', async () => {
    prisma.recipe.findMany.mockResolvedValue([ownedRecipe]);

    await service.findAll('user-1', { search: 'carb' });

    expect(redis.setJson).toHaveBeenCalledWith(
      'recipes:user-1:carb:1:20',
      [ownedRecipe],
      30,
    );
  });

  // T08: findOne() id inexistant -> NotFoundException (404)
  it('throws NotFoundException when the recipe does not exist', async () => {
    prisma.recipe.findUnique.mockResolvedValue(null);

    await expect(service.findOne('user-1', 'missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  // T09: findOne() id d'un autre user -> ForbiddenException (403)
  it('throws ForbiddenException when the recipe belongs to another user', async () => {
    prisma.recipe.findUnique.mockResolvedValue({
      ...ownedRecipe,
      userId: 'someone-else',
    });

    await expect(service.findOne('user-1', 'recipe-1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });

  describe('ensureOwnedRecipe()', () => {
    it("rend la recette de l'utilisateur", async () => {
      prisma.recipe.findUnique.mockResolvedValue(ownedRecipe);

      await expect(
        service.ensureOwnedRecipe('user-1', 'recipe-1'),
      ).resolves.toEqual(ownedRecipe);
    });

    it('refuse une recette introuvable (404)', async () => {
      prisma.recipe.findUnique.mockResolvedValue(null);

      await expect(
        service.ensureOwnedRecipe('user-1', 'missing'),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it("refuse une recette d'un autre utilisateur (403)", async () => {
      prisma.recipe.findUnique.mockResolvedValue({
        ...ownedRecipe,
        userId: 'someone-else',
      });

      await expect(
        service.ensureOwnedRecipe('user-1', 'recipe-1'),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });

  // T10: create() dto complet avec ingr. + etapes -> recette creee
  it('creates a recipe with nested ingredients and steps', async () => {
    prisma.recipe.create.mockResolvedValue({
      ...ownedRecipe,
      recipeIngredients: [],
      steps: [],
    });

    const dto = {
      title: 'Tarte',
      ingredients: [
        { ingredientId: 'ingredient-1', quantity: 2, unit: 'PIECE' as const },
      ],
      steps: [{ stepOrder: 1, instruction: 'Melanger' }],
    };

    const result = await service.create('user-1', dto);

    expect(result).toEqual(
      expect.objectContaining({ id: 'recipe-1', title: 'Tarte' }),
    );
    expect(prisma.recipe.create).toHaveBeenCalledTimes(1);
    expect(redis.deleteByPrefix).toHaveBeenCalledWith('recipes:user-1:');
  });

  describe('createWithTx() (B#88)', () => {
    const dto = {
      title: 'Tarte',
      ingredients: [
        { ingredientId: 'ingredient-1', quantity: 2, unit: 'PIECE' as const },
      ],
    };
    const tx = () => ({
      recipe: { create: jest.fn().mockResolvedValue({ id: 'recipe-tx' }) },
    });
    const egg = {
      id: 'ingredient-1',
      name: 'Oeuf',
      defaultUnit: Unit.PIECE,
      gramsPerTablespoon: null,
    };

    it('écrit et contrôle les unités avec le client reçu, sans toucher au cache ni au client principal', async () => {
      const client = tx();
      givenIngredients([egg]);

      const result = await service.createWithTx(
        client as unknown as Parameters<typeof service.createWithTx>[0],
        'user-1',
        dto,
      );

      expect(result).toEqual({ id: 'recipe-tx' });
      expect(ingredients.ensureOwnedIngredients).toHaveBeenCalledTimes(1);
      expect(ingredients.ensureOwnedIngredients).toHaveBeenCalledWith(
        'user-1',
        ['ingredient-1'],
        client,
      );
      expect(client.recipe.create).toHaveBeenCalledTimes(1);
      expect(prisma.recipe.create).not.toHaveBeenCalled();
      expect(redis.deleteByPrefix).not.toHaveBeenCalled();
    });

    it('refuse un ingrédient d’un autre utilisateur (403) avant toute écriture', async () => {
      const client = tx();
      ingredients.ensureOwnedIngredients.mockRejectedValue(
        new ForbiddenException(ACCESS_DENIED_MESSAGE),
      );

      await expect(
        service.createWithTx(
          client as unknown as Parameters<typeof service.createWithTx>[0],
          'user-1',
          dto,
        ),
      ).rejects.toThrow(new ForbiddenException(ACCESS_DENIED_MESSAGE));
      expect(client.recipe.create).not.toHaveBeenCalled();
    });

    it('refuse un ingrédient inconnu (404) avant toute écriture', async () => {
      const client = tx();
      ingredients.ensureOwnedIngredients.mockRejectedValue(
        new NotFoundException('Ingrédient introuvable'),
      );

      await expect(
        service.createWithTx(
          client as unknown as Parameters<typeof service.createWithTx>[0],
          'user-1',
          dto,
        ),
      ).rejects.toThrow(new NotFoundException('Ingrédient introuvable'));
      expect(client.recipe.create).not.toHaveBeenCalled();
    });

    it('invalidateListCache() vide les listes de l’utilisateur', async () => {
      await service.invalidateListCache('user-1');

      expect(redis.deleteByPrefix).toHaveBeenCalledWith('recipes:user-1:');
    });
  });

  describe('sourceUrl', () => {
    const sourceUrl = 'https://exemple.fr/recette?a=1&b=2';

    it('stores the source address on creation', async () => {
      prisma.recipe.create.mockResolvedValue({ ...ownedRecipe, sourceUrl });

      const result = await service.create('user-1', {
        title: 'Tarte',
        sourceUrl,
      });

      expect(result).toEqual(expect.objectContaining({ sourceUrl }));
      expect(prisma.recipe.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ sourceUrl }) as unknown,
        }),
      );
    });

    it('creates a recipe without source when none is given', async () => {
      prisma.recipe.create.mockResolvedValue({
        ...ownedRecipe,
        sourceUrl: null,
      });

      const result = await service.create('user-1', { title: 'Tarte' });

      expect(result).toEqual(expect.objectContaining({ sourceUrl: null }));
      expect(prisma.recipe.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({ sourceUrl: undefined }) as unknown,
        }),
      );
    });

    it('replaces the source address on update', async () => {
      prisma.recipe.findUnique.mockResolvedValue(ownedRecipe);
      prisma.recipe.update.mockResolvedValue({ ...ownedRecipe, sourceUrl });

      await service.update('user-1', 'recipe-1', { sourceUrl });

      expect(prisma.recipe.update).toHaveBeenCalledWith({
        where: { id: 'recipe-1' },
        data: { sourceUrl },
      });
      expect(redis.deleteByPrefix).toHaveBeenCalledWith('recipes:user-1:');
    });

    it('clears the source address when update receives null', async () => {
      prisma.recipe.findUnique.mockResolvedValue(ownedRecipe);
      prisma.recipe.update.mockResolvedValue({
        ...ownedRecipe,
        sourceUrl: null,
      });

      await service.update('user-1', 'recipe-1', { sourceUrl: null });

      expect(prisma.recipe.update).toHaveBeenCalledWith({
        where: { id: 'recipe-1' },
        data: { sourceUrl: null },
      });
    });

    it('leaves the source address untouched when the field is absent', async () => {
      prisma.recipe.findUnique.mockResolvedValue(ownedRecipe);
      prisma.recipe.update.mockResolvedValue({
        ...ownedRecipe,
        title: 'Autre',
      });

      await service.update('user-1', 'recipe-1', { title: 'Autre' });

      const [{ data }] = prisma.recipe.update.mock.calls[0] as [
        { data: Record<string, unknown> },
      ];
      expect(data).toEqual({ title: 'Autre' });
      expect('sourceUrl' in data).toBe(false);
    });

    it('does not write the source of a recipe owned by someone else', async () => {
      prisma.recipe.findUnique.mockResolvedValue({
        ...ownedRecipe,
        userId: 'someone-else',
      });

      await expect(
        service.update('user-1', 'recipe-1', { sourceUrl }),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(prisma.recipe.update).not.toHaveBeenCalled();
    });
  });

  it('rejects a recipe line whose unit has no equivalent in the ingredient unit', async () => {
    await expect(
      service.create('user-1', {
        title: 'Tarte',
        ingredients: [
          {
            ingredientId: 'ingredient-1',
            quantity: 200,
            unit: Unit.G,
          },
        ],
      }),
    ).rejects.toThrow("L'unité g n'est pas compatible avec « Oeuf » (pièce)");
    expect(prisma.recipe.create).not.toHaveBeenCalled();
  });

  it('rejects a recipe line that uses an ingredient of another user (403)', async () => {
    ingredients.ensureOwnedIngredients.mockRejectedValue(
      new ForbiddenException(ACCESS_DENIED_MESSAGE),
    );

    await expect(
      service.create('user-1', {
        title: 'Tarte',
        ingredients: [
          { ingredientId: 'ingredient-9', quantity: 1, unit: Unit.PIECE },
        ],
      }),
    ).rejects.toThrow(new ForbiddenException(ACCESS_DENIED_MESSAGE));
    expect(ingredients.ensureOwnedIngredients).toHaveBeenCalledWith(
      'user-1',
      ['ingredient-9'],
      prisma,
    );
    expect(prisma.recipe.create).not.toHaveBeenCalled();
    expect(redis.deleteByPrefix).not.toHaveBeenCalled();
  });

  it('rejects a recipe line that uses an unknown ingredient (404)', async () => {
    ingredients.ensureOwnedIngredients.mockRejectedValue(
      new NotFoundException('Ingrédient introuvable'),
    );

    await expect(
      service.create('user-1', {
        title: 'Tarte',
        ingredients: [
          { ingredientId: 'inconnu', quantity: 1, unit: Unit.PIECE },
        ],
      }),
    ).rejects.toThrow(new NotFoundException('Ingrédient introuvable'));
    expect(prisma.recipe.create).not.toHaveBeenCalled();
  });

  describe('ingrédient supprimé entre le contrôle et l’écriture', () => {
    const prismaError = (code: string) =>
      new Prisma.PrismaClientKnownRequestError('erreur', {
        code,
        clientVersion: '7.8.0',
      });
    const line = {
      ingredientId: 'ingredient-1',
      quantity: 2,
      unit: Unit.PIECE,
    };

    it('POST /recipes : P2003 devient 404 « Ingrédient introuvable » et le cache n’est pas vidé', async () => {
      prisma.recipe.create.mockRejectedValue(prismaError('P2003'));

      const attempt = service.create('user-1', {
        title: 'Tarte',
        ingredients: [line],
      });

      await expect(attempt).rejects.toBeInstanceOf(NotFoundException);
      await expect(attempt).rejects.toThrow('Ingrédient introuvable');
      expect(redis.deleteByPrefix).not.toHaveBeenCalled();
    });

    it('POST /recipes : une autre erreur de base reste inchangée', async () => {
      const failure = prismaError('P2002');
      prisma.recipe.create.mockRejectedValue(failure);

      await expect(
        service.create('user-1', { title: 'Tarte', ingredients: [line] }),
      ).rejects.toBe(failure);
    });

    it('POST /recipes/:id/ingredients : P2003 devient 404 « Ingrédient introuvable »', async () => {
      prisma.recipe.findUnique.mockResolvedValue(ownedRecipe);
      prisma.recipeIngredient.create.mockRejectedValue(prismaError('P2003'));

      const attempt = service.addIngredient('user-1', 'recipe-1', line);

      await expect(attempt).rejects.toBeInstanceOf(NotFoundException);
      await expect(attempt).rejects.toThrow('Ingrédient introuvable');
    });

    it('POST /recipes/:id/ingredients : P2002 reste un 409 et une autre erreur reste inchangée', async () => {
      prisma.recipe.findUnique.mockResolvedValue(ownedRecipe);
      prisma.recipeIngredient.create.mockRejectedValueOnce(
        prismaError('P2002'),
      );

      await expect(
        service.addIngredient('user-1', 'recipe-1', line),
      ).rejects.toThrow('Cet ingrédient est déjà dans la recette');

      const failure = new Error('connexion perdue');
      prisma.recipeIngredient.create.mockRejectedValueOnce(failure);
      await expect(
        service.addIngredient('user-1', 'recipe-1', line),
      ).rejects.toBe(failure);
    });
  });

  it('checks every line of the recipe in one ownership check', async () => {
    givenIngredients([
      { id: 'ingredient-1', name: 'Oeuf', defaultUnit: Unit.PIECE },
      { id: 'ingredient-2', name: 'Lait', defaultUnit: Unit.ML },
    ]);
    prisma.recipe.create.mockResolvedValue({ ...ownedRecipe });

    await service.create('user-1', {
      title: 'Crêpes',
      ingredients: [
        { ingredientId: 'ingredient-1', quantity: 2, unit: Unit.PIECE },
        { ingredientId: 'ingredient-2', quantity: 20, unit: Unit.CL },
      ],
    });

    expect(ingredients.ensureOwnedIngredients).toHaveBeenCalledTimes(1);
    expect(ingredients.ensureOwnedIngredients).toHaveBeenCalledWith(
      'user-1',
      ['ingredient-1', 'ingredient-2'],
      prisma,
    );
  });

  it('accepts a compatible unit different from the ingredient unit', async () => {
    givenIngredients([
      { id: 'ingredient-2', name: 'Lait', defaultUnit: Unit.ML },
    ]);
    prisma.recipe.create.mockResolvedValue({ ...ownedRecipe });

    await service.create('user-1', {
      title: 'Crêpes',
      ingredients: [
        {
          ingredientId: 'ingredient-2',
          quantity: 2,
          unit: Unit.CUILLERE_A_SOUPE,
        },
      ],
    });

    expect(prisma.recipe.create).toHaveBeenCalledTimes(1);
  });

  it('checks the unit when adding an ingredient to an existing recipe', async () => {
    prisma.recipe.findUnique.mockResolvedValue(ownedRecipe);

    await expect(
      service.addIngredient('user-1', 'recipe-1', {
        ingredientId: 'ingredient-1',
        quantity: 3,
        unit: Unit.KG,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(prisma.recipeIngredient.create).not.toHaveBeenCalled();
  });

  it('refuses to add an ingredient of another user (403) and an unknown one (404)', async () => {
    prisma.recipe.findUnique.mockResolvedValue(ownedRecipe);
    ingredients.ensureOwnedIngredients.mockRejectedValueOnce(
      new ForbiddenException(ACCESS_DENIED_MESSAGE),
    );

    await expect(
      service.addIngredient('user-1', 'recipe-1', {
        ingredientId: 'ingredient-9',
        quantity: 1,
        unit: Unit.PIECE,
      }),
    ).rejects.toThrow(new ForbiddenException(ACCESS_DENIED_MESSAGE));

    ingredients.ensureOwnedIngredients.mockRejectedValueOnce(
      new NotFoundException('Ingrédient introuvable'),
    );
    await expect(
      service.addIngredient('user-1', 'recipe-1', {
        ingredientId: 'inconnu',
        quantity: 1,
        unit: Unit.PIECE,
      }),
    ).rejects.toThrow(new NotFoundException('Ingrédient introuvable'));
    expect(prisma.recipeIngredient.create).not.toHaveBeenCalled();
  });

  it('throws ForbiddenException on update() for a recipe owned by another user', async () => {
    prisma.recipe.findUnique.mockResolvedValue({
      ...ownedRecipe,
      userId: 'someone-else',
    });

    await expect(
      service.update('user-1', 'recipe-1', { title: 'Autre' }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.recipe.update).not.toHaveBeenCalled();
  });

  it('deletes an owned recipe', async () => {
    prisma.recipe.findUnique.mockResolvedValue(ownedRecipe);
    prisma.recipe.delete.mockResolvedValue(ownedRecipe);

    await service.remove('user-1', 'recipe-1');

    expect(prisma.recipe.delete).toHaveBeenCalledWith({
      where: { id: 'recipe-1' },
    });
    expect(redis.deleteByPrefix).toHaveBeenCalledWith('recipes:user-1:');
  });

  // Une écriture doit vider les listes en cache de cet utilisateur pour qu'elles
  // reflètent immédiatement la modification, sans attendre l'expiration du TTL.
  it('clears the user cached lists when updating a recipe', async () => {
    prisma.recipe.findUnique.mockResolvedValue(ownedRecipe);
    prisma.recipe.update.mockResolvedValue({ ...ownedRecipe, title: 'Autre' });

    await service.update('user-1', 'recipe-1', { title: 'Autre' });

    expect(redis.deleteByPrefix).toHaveBeenCalledWith('recipes:user-1:');
  });

  it('does not clear the cache when the recipe belongs to someone else', async () => {
    prisma.recipe.findUnique.mockResolvedValue({
      ...ownedRecipe,
      userId: 'someone-else',
    });

    await expect(service.remove('user-1', 'recipe-1')).rejects.toBeInstanceOf(
      ForbiddenException,
    );
    expect(redis.deleteByPrefix).not.toHaveBeenCalled();
  });
  it('accepts spoons for a weight ingredient that has an equivalence', async () => {
    givenIngredients([
      {
        id: 'ingredient-3',
        name: 'Farine',
        defaultUnit: Unit.G,
        gramsPerTablespoon: 10,
      },
    ]);
    prisma.recipe.create.mockResolvedValue({ ...ownedRecipe });

    await service.create('user-1', {
      title: 'Gâteau',
      ingredients: [
        {
          ingredientId: 'ingredient-3',
          quantity: 1,
          unit: Unit.CUILLERE_A_SOUPE,
        },
      ],
    });

    expect(prisma.recipe.create).toHaveBeenCalledTimes(1);
  });

  it('accepts spoons for a weight ingredient without equivalence (universal fallback)', async () => {
    givenIngredients([
      {
        id: 'ingredient-3',
        name: 'Farine',
        defaultUnit: Unit.G,
        gramsPerTablespoon: null,
      },
    ]);
    prisma.recipe.create.mockResolvedValue({ ...ownedRecipe });

    await service.create('user-1', {
      title: 'Gâteau',
      ingredients: [
        {
          ingredientId: 'ingredient-3',
          quantity: 1,
          unit: Unit.CUILLERE_A_CAFE,
        },
      ],
    });

    expect(prisma.recipe.create).toHaveBeenCalledTimes(1);
  });

  it('asks for the equivalence when a volume other than a spoon is used for a weight ingredient without one', async () => {
    givenIngredients([
      {
        id: 'ingredient-3',
        name: 'Farine',
        defaultUnit: Unit.G,
        gramsPerTablespoon: null,
      },
    ]);

    await expect(
      service.create('user-1', {
        title: 'Gâteau',
        ingredients: [
          {
            ingredientId: 'ingredient-3',
            quantity: 1,
            unit: Unit.CL,
          },
        ],
      }),
    ).rejects.toThrow("renseigne d'abord son équivalence");
  });

  it('refuse deux lignes du même ingrédient dans une recette (400)', async () => {
    givenIngredients([
      {
        id: 'ingredient-3',
        name: 'Farine',
        defaultUnit: Unit.G,
        gramsPerTablespoon: 10,
      },
    ]);

    await expect(
      service.create('user-1', {
        title: 'Gâteau',
        ingredients: [
          { ingredientId: 'ingredient-3', quantity: 600, unit: Unit.G },
          {
            ingredientId: 'ingredient-3',
            quantity: 3,
            unit: Unit.CUILLERE_A_SOUPE,
          },
        ],
      }),
    ).rejects.toThrow('apparaît plusieurs fois dans la recette');
    expect(prisma.recipe.create).not.toHaveBeenCalled();
  });
  describe('updateIngredient()', () => {
    const line = {
      recipeId: 'recipe-1',
      ingredientId: 'ingredient-1',
      quantity: 2,
      unit: Unit.PIECE,
    };

    beforeEach(() => {
      prisma.recipe.findUnique.mockResolvedValue(ownedRecipe);
      prisma.recipeIngredient.findUnique.mockResolvedValue(line);
      prisma.recipeIngredient.update.mockResolvedValue({ ...line });
    });

    it('updates the quantity and keeps the unit of the line', async () => {
      await service.updateIngredient('user-1', 'recipe-1', 'ingredient-1', {
        quantity: 6,
      });

      expect(prisma.recipeIngredient.update).toHaveBeenCalledWith({
        where: {
          recipeId_ingredientId: {
            recipeId: 'recipe-1',
            ingredientId: 'ingredient-1',
          },
        },
        data: { quantity: 6, unit: Unit.PIECE },
        include: { ingredient: true },
      });
    });

    it('refuses a unit without equivalent in the ingredient unit and leaves the line intact', async () => {
      await expect(
        service.updateIngredient('user-1', 'recipe-1', 'ingredient-1', {
          unit: Unit.G,
        }),
      ).rejects.toThrow("L'unité g n'est pas compatible avec « Oeuf » (pièce)");
      expect(prisma.recipeIngredient.update).not.toHaveBeenCalled();
    });

    it('returns 404 when the ingredient is not in the recipe', async () => {
      prisma.recipeIngredient.findUnique.mockResolvedValue(null);

      await expect(
        service.updateIngredient('user-1', 'recipe-1', 'ingredient-1', {
          quantity: 3,
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    it('refuses an ingredient of another user (403) and leaves the line intact', async () => {
      ingredients.ensureOwnedIngredients.mockRejectedValue(
        new ForbiddenException(ACCESS_DENIED_MESSAGE),
      );

      await expect(
        service.updateIngredient('user-1', 'recipe-1', 'ingredient-1', {
          quantity: 3,
        }),
      ).rejects.toThrow(new ForbiddenException(ACCESS_DENIED_MESSAGE));
      expect(prisma.recipeIngredient.update).not.toHaveBeenCalled();
    });

    it('refuses to edit the recipe of another user', async () => {
      prisma.recipe.findUnique.mockResolvedValue({
        ...ownedRecipe,
        userId: 'user-2',
      });

      await expect(
        service.updateIngredient('user-1', 'recipe-1', 'ingredient-1', {
          quantity: 3,
        }),
      ).rejects.toBeInstanceOf(ForbiddenException);
    });
  });
});
