import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  InternalServerErrorException,
  Logger,
  NotFoundException,
} from '@nestjs/common';
import { Prisma, Unit } from '@prisma/client';
import { ACCESS_DENIED_MESSAGE } from '../../common/messages';
import { IngredientsService } from '../../ingredients/services/ingredients.service';
import { UserWriteQueue } from '../../common/user-write-queue';
import type { PrismaService } from '../../prisma/services/prisma.service';
import { RecipesService } from '../../recipes/services/recipes.service';
import { normalizeIngredientName } from '../parsers/catalog-matcher';
import type { RedisService } from '../../redis/services/redis.service';
import type { ConfirmImportDto } from '../dtos/confirm-import.dto';
import { ImportBusyException } from '../filters/import-busy.exception';
import { ConfirmConcurrencyService } from './confirm-concurrency.service';
import { RecipeImportConfirmService } from './recipe-import-confirm.service';

const USER = 'user-1';
const OTHER_USER = 'user-2';

interface IngredientRow {
  id: string;
  userId: string;
  name: string;
  defaultUnit: Unit;
  gramsPerTablespoon: number | null;
}
interface RecipeRow {
  id: string;
  userId: string;
  title: string;
  sourceUrl: string | null;
  recipeIngredients: Array<{
    ingredientId: string;
    quantity: number;
    unit: Unit;
    ingredient: IngredientRow;
  }>;
  steps: Array<{ stepOrder: number; instruction: string }>;
}
interface State {
  ingredients: IngredientRow[];
  recipes: RecipeRow[];
}

// Comme la vraie erreur de l'adaptateur : le détail de la base contient la clé
// normalisée du nom, qui ne doit jamais atteindre les journaux ni la réponse.
const DB_DETAIL =
  'Key (user_id, ingredient_match_key(name))=(user-1, oeuf) already exists.';
const uniqueViolation = () =>
  new Prisma.PrismaClientKnownRequestError('doublon', {
    code: 'P2002',
    clientVersion: 'test',
    meta: { driverAdapterError: { cause: { detail: DB_DETAIL } } },
  });

// Base factice transactionnelle : `$transaction` travaille sur une copie et ne
// la valide que si le rappel réussit (tout ou rien). Tout appel direct sur le
// client principal, hors transaction, est compté.
class FakeDatabase {
  committed: State = { ingredients: [], recipes: [] };
  outsideCalls = 0;
  transactions = 0;
  /** Appelé avant chaque insertion d'ingrédients dans une transaction. */
  beforeIngredientInsert: (state: State, attempt: number) => void = () =>
    undefined;
  failOnRecipeCreate: Error | null = null;
  /** Erreur levée à l'ouverture de la transaction (pool épuisé, par exemple). */
  failOnTransactionStart: Error | null = null;
  /** Tant qu'elle n'est pas résolue, les transactions restent ouvertes. */
  holdTransactions: Promise<void> | null = null;
  private nextId = 1;

  private clientFor(state: State) {
    const insertAttempts = () => this.transactions;
    return {
      ingredient: {
        findMany: jest.fn(
          ({
            where,
          }: {
            where: { userId?: string; id?: { in: string[] } };
          }): Promise<IngredientRow[]> =>
            Promise.resolve(
              state.ingredients
                .filter(
                  (row) =>
                    (where.userId === undefined ||
                      row.userId === where.userId) &&
                    (!where.id || where.id.in.includes(row.id)),
                )
                .sort((a, b) => a.name.localeCompare(b.name)),
            ),
        ),
        createManyAndReturn: jest.fn(
          ({
            data,
          }: {
            data: Array<{ userId: string; name: string; defaultUnit: Unit }>;
          }): Promise<IngredientRow[]> => {
            this.beforeIngredientInsert(state, insertAttempts());
            const rows: IngredientRow[] = [];
            for (const item of data) {
              // Comme l'index unique de la base : même utilisateur et même clé
              // normalisée (casse, accents, « œ », pluriel simple).
              const clash = state.ingredients.some(
                (row) =>
                  row.userId === item.userId &&
                  normalizeIngredientName(row.name) ===
                    normalizeIngredientName(item.name),
              );
              if (clash) return Promise.reject(uniqueViolation());
              const row = {
                id: `ing-${this.nextId++}`,
                gramsPerTablespoon: null,
                ...item,
              };
              state.ingredients.push(row);
              rows.push(row);
            }
            return Promise.resolve(rows);
          },
        ),
      },
      recipe: {
        create: jest.fn(
          ({
            data,
          }: {
            data: {
              userId: string;
              title: string;
              sourceUrl?: string;
              recipeIngredients?: {
                create: Array<{
                  ingredientId: string;
                  quantity: number;
                  unit: Unit;
                }>;
              };
              steps?: {
                create: Array<{ stepOrder: number; instruction: string }>;
              };
            };
          }): Promise<RecipeRow> => {
            if (this.failOnRecipeCreate) {
              return Promise.reject(this.failOnRecipeCreate);
            }
            const recipe: RecipeRow = {
              id: `recipe-${this.nextId++}`,
              userId: data.userId,
              title: data.title,
              sourceUrl: data.sourceUrl ?? null,
              recipeIngredients: (data.recipeIngredients?.create ?? []).map(
                (line) => ({
                  ...line,
                  ingredient: state.ingredients.find(
                    (row) => row.id === line.ingredientId,
                  ) as IngredientRow,
                }),
              ),
              steps: data.steps?.create ?? [],
            };
            state.recipes.push(recipe);
            return Promise.resolve(recipe);
          },
        ),
      },
    };
  }

  /** Client principal : aucune lecture ni écriture ne doit en sortir. */
  readonly prisma = (() => {
    const outside = () =>
      jest.fn(() => {
        this.outsideCalls++;
        return Promise.reject(new Error('appel hors transaction'));
      });
    return {
      ingredient: {
        findMany: outside(),
        create: outside(),
        createMany: outside(),
        createManyAndReturn: outside(),
      },
      recipe: { create: outside() },
      $transaction: jest.fn(
        async <T>(callback: (tx: unknown) => Promise<T>): Promise<T> => {
          this.transactions++;
          if (this.failOnTransactionStart) throw this.failOnTransactionStart;
          if (this.holdTransactions) await this.holdTransactions;
          const working: State = structuredClone(this.committed);
          const result = await callback(this.clientFor(working));
          this.committed = working;
          return result;
        },
      ),
    };
  })();
}

function line(
  extra: Record<string, unknown>,
  quantity = 1,
  unit: Unit = Unit.G,
) {
  return { quantity, unit, ...extra };
}

function draft(
  ingredients: Array<Record<string, unknown>>,
  extra: Record<string, unknown> = {},
): ConfirmImportDto {
  return {
    title: 'Tarte aux pommes',
    sourceUrl: 'https://recettes.exemple.fr/tarte?jeton=SECRET123',
    ingredients,
    steps: [
      { stepOrder: 1, instruction: 'Étaler la pâte.' },
      { stepOrder: 2, instruction: 'Cuire 30 minutes.' },
    ],
    ...extra,
  } as unknown as ConfirmImportDto;
}

const row = (
  id: string,
  name: string,
  defaultUnit: Unit = Unit.G,
  userId = USER,
): IngredientRow => ({
  id,
  userId,
  name,
  defaultUnit,
  gramsPerTablespoon: null,
});

function setup() {
  const db = new FakeDatabase();
  const redis = {
    deleteByPrefix: jest.fn(() => Promise.resolve()),
    // Capture l'état de la base au moment où le cache est vidé.
    recipesWhenCleared: [] as number[],
  };
  redis.deleteByPrefix.mockImplementation(() => {
    redis.recipesWhenCleared.push(db.committed.recipes.length);
    return Promise.resolve();
  });
  const prisma = db.prisma as unknown as PrismaService;
  const concurrency = new ConfirmConcurrencyService();
  const ingredients = new IngredientsService(prisma, new UserWriteQueue());
  const service = new RecipeImportConfirmService(
    prisma,
    ingredients,
    new RecipesService(prisma, redis as unknown as RedisService, ingredients),
    concurrency,
  );
  return { db, redis, service, concurrency };
}

describe('RecipeImportConfirmService', () => {
  let warn: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
  });
  afterEach(() => {
    jest.restoreAllMocks();
  });

  // Tout passe par le client de la transaction : jamais par le client principal.
  const expectNothingOutsideTransaction = (db: FakeDatabase) =>
    expect(db.outsideCalls).toBe(0);

  describe('succès', () => {
    it('crée les ingrédients manquants avec majuscule, réutilise ceux du catalogue (casse et accents différents) et enregistre la recette', async () => {
      const { db, redis, service } = setup();
      db.committed.ingredients = [
        row('ing-beurre', 'Beurre'),
        // Ancienne donnée en minuscules : le brouillon dit « Farine ».
        row('ing-farine', 'farine'),
        row('ing-oeufs', 'Œufs', Unit.PIECE),
      ];

      const result = await service.confirm(
        USER,
        draft([
          line({ ingredientId: 'ing-beurre' }, 100),
          line({ name: 'Farine' }, 200),
          line({ name: 'oeuf' }, 2, Unit.PIECE),
          line({ name: 'Lait' }, 25, Unit.CL),
          line({ name: 'Sucre roux' }, 50),
        ]),
      );

      expect(result.createdIngredients).toEqual([
        { id: expect.any(String) as string, name: 'Lait' },
        { id: expect.any(String) as string, name: 'Sucre roux' },
      ]);
      expect(db.committed.ingredients.map((i) => i.name).sort()).toEqual([
        'Beurre',
        'Lait',
        'Sucre roux',
        'farine',
        'Œufs',
      ]);
      expect(result).toMatchObject({
        userId: USER,
        title: 'Tarte aux pommes',
        sourceUrl: 'https://recettes.exemple.fr/tarte?jeton=SECRET123',
        steps: [
          { stepOrder: 1, instruction: 'Étaler la pâte.' },
          { stepOrder: 2, instruction: 'Cuire 30 minutes.' },
        ],
      });
      const byId = Object.fromEntries(
        result.recipeIngredients.map((l) => [l.ingredientId, l.quantity]),
      );
      expect(byId).toEqual({
        'ing-beurre': 100,
        'ing-farine': 200,
        'ing-oeufs': 2,
        [result.createdIngredients[0].id]: 25,
        [result.createdIngredients[1].id]: 50,
      });
      expect(db.committed.recipes).toHaveLength(1);
      expect(redis.deleteByPrefix).toHaveBeenCalledTimes(1);
      expect(redis.deleteByPrefix).toHaveBeenCalledWith('recipes:user-1:');
      expectNothingOutsideTransaction(db);
    });

    it('répond avec une liste vide quand tous les ingrédients existent déjà', async () => {
      const { db, service } = setup();
      db.committed.ingredients = [row('ing-sel', 'Sel')];

      const result = await service.confirm(
        USER,
        draft([line({ ingredientId: 'ing-sel' })]),
      );

      expect(result.createdIngredients).toEqual([]);
      expect(db.committed.ingredients).toHaveLength(1);
    });

    it('accepte un brouillon sans étape ni adresse source', async () => {
      const { service } = setup();

      const result = await service.confirm(USER, {
        title: 'Salade',
        ingredients: [line({ name: 'Tomate' }, 3, Unit.PIECE)],
      });

      expect(result.steps).toEqual([]);
      expect(result.sourceUrl).toBeNull();
    });

    it('ne lit et n’écrit que pour l’utilisateur du jeton : un ingrédient du même nom chez un autre reste intact', async () => {
      const { db, service } = setup();
      db.committed.ingredients = [
        row('autre-lait', 'Lait', Unit.ML, OTHER_USER),
      ];

      const result = await service.confirm(
        USER,
        draft([line({ name: 'Lait' }, 1, Unit.ML)]),
      );

      expect(result.createdIngredients).toHaveLength(1);
      expect(
        db.committed.ingredients.filter((i) => i.userId === USER),
      ).toHaveLength(1);
      expect(
        db.committed.ingredients.filter((i) => i.userId === OTHER_USER),
      ).toHaveLength(1);
      expect(db.committed.recipes[0].userId).toBe(USER);
    });
  });

  describe('un même ingrédient présent plusieurs fois', () => {
    it('ne crée qu’un ingrédient et fusionne les quantités quand l’unité est identique (noms qui se rapprochent)', async () => {
      const { db, service } = setup();

      const result = await service.confirm(
        USER,
        draft([
          line({ name: 'Lait' }, 25, Unit.CL),
          line({ name: 'lait' }, 0.1, Unit.CL),
          line({ name: 'Laits' }, 5, Unit.CL),
        ]),
      );

      expect(result.createdIngredients).toHaveLength(1);
      expect(db.committed.ingredients).toHaveLength(1);
      expect(result.recipeIngredients).toHaveLength(1);
      expect(result.recipeIngredients[0].quantity).toBe(30.1);
    });

    it('fusionne une ligne par identifiant et une ligne par nom qui désignent le même ingrédient', async () => {
      const { db, service } = setup();
      db.committed.ingredients = [row('ing-farine', 'farine')];

      const result = await service.confirm(
        USER,
        draft([
          line({ ingredientId: 'ing-farine' }, 100),
          line({ name: 'Farine' }, 150),
        ]),
      );

      expect(result.createdIngredients).toEqual([]);
      expect(result.recipeIngredients).toHaveLength(1);
      expect(result.recipeIngredients[0]).toMatchObject({
        ingredientId: 'ing-farine',
        quantity: 250,
      });
    });

    it('fusionne deux lignes du même identifiant', async () => {
      const { db, service } = setup();
      db.committed.ingredients = [row('ing-sel', 'Sel')];

      const result = await service.confirm(
        USER,
        draft([
          line({ ingredientId: 'ing-sel' }, 2),
          line({ ingredientId: 'ing-sel' }, 3),
        ]),
      );

      expect(result.recipeIngredients).toHaveLength(1);
      expect(result.recipeIngredients[0].quantity).toBe(5);
    });

    it('refuse en 400, sans rien enregistrer, des unités différentes pour le même ingrédient', async () => {
      const { db, redis, service } = setup();
      db.committed.ingredients = [row('ing-farine', 'Farine')];

      const attempt = service.confirm(
        USER,
        draft([
          line({ name: 'Lait' }, 1, Unit.L),
          line({ name: 'Farine' }, 200, Unit.G),
          line({ ingredientId: 'ing-farine' }, 1, Unit.KG),
        ]),
      );

      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow(
        "Les lignes d'ingrédients 2 et 3 désignent le même ingrédient avec des unités différentes (g et kg) : regroupe-les sur une seule ligne",
      );
      expect(db.committed.ingredients).toHaveLength(1);
      expect(db.committed.recipes).toEqual([]);
      expect(redis.deleteByPrefix).not.toHaveBeenCalled();
    });
  });

  describe('quantités totales après fusion', () => {
    const invalidTotal = (name: string) =>
      `La quantité totale de « ${name} » n'est pas valide`;

    it('refuse en 400 un total arrondi à 0 (0,0001 + 0,0001), sans rien enregistrer', async () => {
      const { db, redis, service } = setup();
      const before = structuredClone(db.committed);

      const attempt = service.confirm(
        USER,
        draft([
          line({ name: 'farine' }, 0.0001),
          line({ name: 'Farine' }, 0.0001),
        ]),
      );

      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow(invalidTotal('Farine'));
      expect(db.committed).toEqual(before);
      expect(redis.deleteByPrefix).not.toHaveBeenCalled();
    });

    it('nomme l’ingrédient du catalogue quand les lignes sont désignées par identifiant', async () => {
      const { db, service } = setup();
      db.committed.ingredients = [row('ing-sel', 'Sel fin')];

      const attempt = service.confirm(
        USER,
        draft([
          line({ ingredientId: 'ing-sel' }, 0.0001),
          line({ ingredientId: 'ing-sel' }, 0.0001),
        ]),
      );

      await expect(attempt).rejects.toThrow(invalidTotal('Sel fin'));
    });

    it('répond 403 quand l’identifiant fautif est celui d’un autre utilisateur, avant le contrôle des quantités', async () => {
      const { db, service } = setup();
      db.committed.ingredients = [
        row('ing-autre', 'Secret', Unit.G, OTHER_USER),
      ];

      const attempt = service.confirm(
        USER,
        draft([
          line({ ingredientId: 'ing-autre' }, 0.0001),
          line({ ingredientId: 'ing-autre' }, 0.0001),
        ]),
      );

      await expect(attempt).rejects.toThrow(ForbiddenException);
      await expect(attempt).rejects.toThrow(ACCESS_DENIED_MESSAGE);
      await expect(attempt).rejects.not.toThrow(/Secret/);
    });

    it('répond 404 quand l’identifiant fautif est inconnu, avant le contrôle des quantités', async () => {
      const { service } = setup();

      const attempt = service.confirm(
        USER,
        draft([
          line({ ingredientId: 'ing-inconnu' }, 0.0001),
          line({ ingredientId: 'ing-inconnu' }, 0.0001),
        ]),
      );

      await expect(attempt).rejects.toThrow(NotFoundException);
      await expect(attempt).rejects.toThrow('Ingrédient introuvable');
    });

    it('refuse en 400 deux lignes à 600 000 : le total dépasse le plafond de 1 000 000', async () => {
      const { db, service } = setup();
      const before = structuredClone(db.committed);

      const attempt = service.confirm(
        USER,
        draft([
          line({ name: 'Farine' }, 600_000),
          line({ name: 'Farine' }, 600_000),
        ]),
      );

      await expect(attempt).rejects.toThrow(invalidTotal('Farine'));
      expect(db.committed).toEqual(before);
    });

    it('refuse en 400 un total infini (1e306 + 1e306) même si le brouillon n’a pas été validé', async () => {
      const { db, service } = setup();
      const before = structuredClone(db.committed);

      const attempt = service.confirm(
        USER,
        draft([
          line({ name: 'Farine' }, 1e306),
          line({ name: 'Farine' }, 1e306),
        ]),
      );

      await expect(attempt).rejects.toThrow(invalidTotal('Farine'));
      expect(db.committed).toEqual(before);
    });

    it('accepte un total pile au plafond et une ligne seule normale', async () => {
      const { service } = setup();

      const result = await service.confirm(
        USER,
        draft([
          line({ name: 'Farine' }, 500_000),
          line({ name: 'farine' }, 500_000),
          line({ name: 'Sel' }, 5),
        ]),
      );

      expect(
        result.recipeIngredients.map((l) => l.quantity).sort((a, b) => a - b),
      ).toEqual([5, 1_000_000]);
    });

    it('additionne avant d’arrondir : 0,0001 + 0,0001 + 5 donne 5, pas une quantité perdue', async () => {
      const { service } = setup();

      const result = await service.confirm(
        USER,
        draft([
          line({ name: 'Sel' }, 0.0001),
          line({ name: 'sel' }, 0.0001),
          line({ name: 'Sel' }, 5),
        ]),
      );

      expect(result.recipeIngredients).toHaveLength(1);
      expect(result.recipeIngredients[0].quantity).toBe(5);
    });
  });

  describe('tout ou rien', () => {
    it('une unité incompatible avec un ingrédient existant annule aussi les ingrédients créés avant', async () => {
      const { db, redis, service } = setup();
      db.committed.ingredients = [row('ing-farine', 'Farine', Unit.G)];
      const before = structuredClone(db.committed);

      const attempt = service.confirm(
        USER,
        draft([
          line({ name: 'Lait' }, 1, Unit.L),
          line({ name: 'Sucre roux' }, 50),
          line({ ingredientId: 'ing-farine' }, 2, Unit.PIECE),
        ]),
      );

      await expect(attempt).rejects.toThrow(BadRequestException);
      await expect(attempt).rejects.toThrow(
        "L'unité pièce n'est pas compatible avec « Farine » (g)",
      );
      expect(db.committed).toEqual(before);
      expect(redis.deleteByPrefix).not.toHaveBeenCalled();
      expectNothingOutsideTransaction(db);
    });

    it('refuse en 403 l’ingrédient d’un autre utilisateur et ne crée rien', async () => {
      const { db, redis, service } = setup();
      db.committed.ingredients = [
        row('ing-autre', 'Secret', Unit.G, OTHER_USER),
      ];
      const before = structuredClone(db.committed);

      const attempt = service.confirm(
        USER,
        draft([
          line({ name: 'Lait' }, 1, Unit.L),
          line({ ingredientId: 'ing-autre' }),
        ]),
      );

      await expect(attempt).rejects.toThrow(ForbiddenException);
      await expect(attempt).rejects.toThrow(ACCESS_DENIED_MESSAGE);
      await expect(attempt).rejects.not.toThrow(/Secret/);
      expect(db.committed).toEqual(before);
      expect(redis.deleteByPrefix).not.toHaveBeenCalled();
    });

    it('refuse en 404 un identifiant inconnu et ne crée rien', async () => {
      const { db, redis, service } = setup();
      db.committed.ingredients = [row('ing-sel', 'Sel')];
      const before = structuredClone(db.committed);

      const attempt = service.confirm(
        USER,
        draft([
          line({ name: 'Lait' }, 1, Unit.L),
          line({ ingredientId: 'ing-sel' }),
          line({ ingredientId: 'ing-inconnu' }),
        ]),
      );

      await expect(attempt).rejects.toThrow(NotFoundException);
      await expect(attempt).rejects.toThrow('Ingrédient introuvable');
      expect(db.committed).toEqual(before);
      expect(redis.deleteByPrefix).not.toHaveBeenCalled();
    });

    it('contrôle plusieurs ingrédients désignés par identifiant sans sortir de la transaction', async () => {
      const { db, service } = setup();
      db.committed.ingredients = [
        row('ing-sel', 'Sel'),
        row('ing-poivre', 'Poivre'),
      ];

      await service.confirm(
        USER,
        draft([
          line({ ingredientId: 'ing-sel' }),
          line({ ingredientId: 'ing-poivre' }),
        ]),
      );

      expectNothingOutsideTransaction(db);
    });

    it('une panne à l’écriture de la recette annule les ingrédients créés et répond 500 avec un message fixe', async () => {
      const { db, redis, service } = setup();
      db.failOnRecipeCreate = new Error('connexion perdue : secret-interne');
      const before = structuredClone(db.committed);

      const attempt = service.confirm(
        USER,
        draft([line({ name: 'Lait' }, 1, Unit.L)]),
      );

      await expect(attempt).rejects.toThrow(InternalServerErrorException);
      await expect(attempt).rejects.toThrow(
        "Une erreur est survenue pendant l'enregistrement de la recette",
      );
      await expect(attempt).rejects.not.toThrow(/secret-interne/);
      expect(db.committed).toEqual(before);
      expect(db.prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(redis.deleteByPrefix).not.toHaveBeenCalled();
      expectNothingOutsideTransaction(db);
    });

    it('refuse deux étapes de même numéro en 400 avant toute transaction', async () => {
      const { db, service } = setup();

      const attempt = service.confirm(
        USER,
        draft([line({ name: 'Lait' }, 1, Unit.L)], {
          steps: [
            { stepOrder: 1, instruction: 'A' },
            { stepOrder: 1, instruction: 'B' },
          ],
        }),
      );

      await expect(attempt).rejects.toThrow(
        'Deux étapes portent le même numéro : numérote-les sans doublon',
      );
      expect(db.prisma.$transaction).not.toHaveBeenCalled();
    });
  });

  describe('plafond de confirmations simultanées', () => {
    const takeAllTokens = (concurrency: ConfirmConcurrencyService) =>
      [1, 2, 3].map(() => concurrency.tryAcquire());

    it('répond 503 avec Retry-After au-delà de 3, sans ouvrir de transaction ni toucher au cache', async () => {
      const { db, redis, service, concurrency } = setup();
      takeAllTokens(concurrency);

      const attempt = service.confirm(
        USER,
        draft([line({ name: 'Lait' }, 1, Unit.L)]),
      );

      await expect(attempt).rejects.toThrow(ImportBusyException);
      await expect(attempt).rejects.toMatchObject({
        status: 503,
        retryAfterSeconds: 2,
      });
      await expect(attempt).rejects.toThrow(
        'Le service est occupé, réessaie dans un instant',
      );
      expect(db.prisma.$transaction).not.toHaveBeenCalled();
      expect(redis.deleteByPrefix).not.toHaveBeenCalled();
    });

    it('laisse passer 3 confirmations en parallèle puis refuse la 4e, et reprend dès qu’une place se libère', async () => {
      const { db, service } = setup();
      let open: () => void = () => undefined;
      db.holdTransactions = new Promise<void>((resolve) => {
        open = resolve;
      });
      const confirmLait = (name: string) =>
        service.confirm(USER, draft([line({ name }, 1, Unit.L)]));

      const running = [
        confirmLait('Lait A'),
        confirmLait('Lait B'),
        confirmLait('Lait C'),
      ];
      await expect(confirmLait('Lait D')).rejects.toThrow(ImportBusyException);

      open();
      await Promise.all(running);
      await expect(confirmLait('Lait E')).resolves.toBeDefined();
    });

    it.each([
      ['un succès', () => undefined],
      [
        'une erreur de validation (400)',
        (db: FakeDatabase) => {
          db.failOnRecipeCreate = new BadRequestException('refus');
        },
      ],
      [
        'une panne inattendue (500)',
        (db: FakeDatabase) => {
          db.failOnRecipeCreate = new Error('panne');
        },
      ],
      [
        'un délai de transaction (503)',
        (db: FakeDatabase) => {
          db.failOnTransactionStart = new Prisma.PrismaClientKnownRequestError(
            'x',
            { code: 'P2028', clientVersion: 'test' },
          );
        },
      ],
    ])('libère le jeton après %s', async (_label, prepare) => {
      const { db, service, concurrency } = setup();
      prepare(db);

      await service
        .confirm(USER, draft([line({ name: 'Lait' }, 1, Unit.L)]))
        .catch(() => undefined);

      const tokens = takeAllTokens(concurrency);
      expect(tokens.every((token) => token !== null)).toBe(true);
    });

    it('ne prend jamais de jeton quand deux étapes portent le même numéro', async () => {
      const { service, concurrency } = setup();

      await service
        .confirm(
          USER,
          draft([line({ name: 'Lait' }, 1, Unit.L)], {
            steps: [
              { stepOrder: 1, instruction: 'A' },
              { stepOrder: 1, instruction: 'B' },
            ],
          }),
        )
        .catch(() => undefined);

      expect(takeAllTokens(concurrency).every((token) => token !== null)).toBe(
        true,
      );
    });

    it('a son propre compteur, distinct de celui de l’aperçu', () => {
      const confirms = new ConfirmConcurrencyService();
      const tokens = takeAllTokens(confirms);

      expect(tokens.every((token) => token !== null)).toBe(true);
      expect(confirms.tryAcquire()).toBeNull();
    });
  });

  describe('erreurs de la base traduites', () => {
    const prismaError = (code: string, message = 'détail interne') =>
      new Prisma.PrismaClientKnownRequestError(message, {
        code,
        clientVersion: 'test',
      });

    it.each([
      ['Unable to start a transaction in the given time.'],
      ['Transaction already closed: expired transaction'],
    ])(
      'traduit le délai de transaction P2028 (« %s ») en 503 avec Retry-After et message fixe',
      async (message) => {
        const { db, redis, service } = setup();
        db.failOnTransactionStart = prismaError('P2028', message);

        const attempt = service.confirm(
          USER,
          draft([line({ name: 'Lait' }, 1, Unit.L)]),
        );

        await expect(attempt).rejects.toThrow(ImportBusyException);
        await expect(attempt).rejects.toMatchObject({
          status: 503,
          retryAfterSeconds: 2,
        });
        await expect(attempt).rejects.not.toThrow(/transaction|détail/i);
        expect(db.prisma.$transaction).toHaveBeenCalledTimes(1);
        expect(redis.deleteByPrefix).not.toHaveBeenCalled();
        // Journaux : le nom de l'erreur seulement, pas son message.
        const logged = JSON.stringify(warn.mock.calls);
        expect(logged).toContain('PrismaClientKnownRequestError');
        expect(logged).not.toContain('Unable to start');
        expect(logged).not.toContain('expired');
      },
    );

    it('traduit un ingrédient supprimé entre-temps (P2003) en 404 « Ingrédient introuvable »', async () => {
      const { db, service } = setup();
      db.failOnRecipeCreate = prismaError('P2003');

      const attempt = service.confirm(
        USER,
        draft([line({ name: 'Lait' }, 1, Unit.L)]),
      );

      await expect(attempt).rejects.toThrow(NotFoundException);
      await expect(attempt).rejects.toThrow('Ingrédient introuvable');
    });

    it('laisse en 500 générique une autre erreur Prisma', async () => {
      const { db, service } = setup();
      db.failOnRecipeCreate = prismaError('P2025');

      await expect(
        service.confirm(USER, draft([line({ name: 'Lait' }, 1, Unit.L)])),
      ).rejects.toThrow(InternalServerErrorException);
    });
  });

  describe('création simultanée du même nom (P2002)', () => {
    it('relance la transaction une fois et réutilise l’ingrédient créé entre-temps', async () => {
      const { db, service } = setup();
      // Entre la lecture du catalogue et l'insertion, une autre requête crée « Lait ».
      db.beforeIngredientInsert = (state, attempt) => {
        if (attempt === 1) {
          db.committed.ingredients.push(row('ing-concurrent', 'Lait', Unit.L));
          state.ingredients.push(row('ing-concurrent', 'Lait', Unit.L));
        }
      };

      const result = await service.confirm(
        USER,
        draft([line({ name: 'Lait' }, 1, Unit.L)]),
      );

      expect(db.prisma.$transaction).toHaveBeenCalledTimes(2);
      expect(result.createdIngredients).toEqual([]);
      expect(result.recipeIngredients[0].ingredientId).toBe('ing-concurrent');
      expect(
        db.committed.ingredients.filter((i) => i.name === 'Lait'),
      ).toHaveLength(1);
    });

    it('quasi-doublon : « Œuf » demandé pendant que « Oeuf » est créé ailleurs, la relance réutilise « Oeuf »', async () => {
      const { db, service } = setup();
      db.beforeIngredientInsert = (state, attempt) => {
        if (attempt === 1) {
          db.committed.ingredients.push(row('ing-concurrent', 'Oeuf', Unit.G));
          state.ingredients.push(row('ing-concurrent', 'Oeuf', Unit.G));
        }
      };

      const result = await service.confirm(
        USER,
        draft([line({ name: 'Œuf' }, 2, Unit.G)]),
      );

      expect(db.prisma.$transaction).toHaveBeenCalledTimes(2);
      expect(result.createdIngredients).toEqual([]);
      expect(result.recipeIngredients[0].ingredientId).toBe('ing-concurrent');
      expect(db.committed.ingredients.map((i) => i.name)).toEqual(['Oeuf']);
      expectNothingOutsideTransaction(db);
    });

    it('quasi-doublon déjà au catalogue : « Œuf » réutilise « Oeuf » du premier coup, sans relance', async () => {
      const { db, service } = setup();
      db.committed.ingredients.push(row('ing-oeuf', 'Oeuf', Unit.G));

      const result = await service.confirm(
        USER,
        draft([
          line({ name: 'Œuf' }, 1, Unit.G),
          line({ name: 'oeufs' }, 2, Unit.G),
        ]),
      );

      expect(db.prisma.$transaction).toHaveBeenCalledTimes(1);
      expect(result.createdIngredients).toEqual([]);
      expect(result.recipeIngredients).toHaveLength(1);
      expect(result.recipeIngredients[0]).toMatchObject({
        ingredientId: 'ing-oeuf',
        quantity: 3,
      });
      expect(db.committed.ingredients).toHaveLength(1);
    });

    it('quasi-doublon qui revient au deuxième passage : 409 sans le détail de la base ni le nom dans les journaux', async () => {
      const { db, service } = setup();
      // Un ingrédient de même clé réapparaît à chaque tentative sans figurer au
      // catalogue lu : la clé de la base le refuse toujours.
      db.beforeIngredientInsert = (state) => {
        state.ingredients.push(row('ing-concurrent', 'Oeufs', Unit.G));
      };

      const error: unknown = await service
        .confirm(USER, draft([line({ name: 'Œuf' }, 1, Unit.G)]))
        .catch((e: unknown) => e);

      expect(error).toBeInstanceOf(ConflictException);
      const exposed = JSON.stringify(
        (error as ConflictException).getResponse(),
      );
      expect(exposed).not.toContain('match_key');
      expect(exposed.toLowerCase()).not.toContain('oeuf');
      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).not.toContain('match_key');
      expect(logged.toLowerCase()).not.toContain('oeuf');
    });

    it('répond 409 avec un message français au deuxième échec, sans rien enregistrer ni vider le cache', async () => {
      const { db, redis, service } = setup();
      // Le même nom exact réapparaît à chaque tentative.
      db.beforeIngredientInsert = (state) => {
        state.ingredients.push(row('ing-concurrent', 'Lait', Unit.L));
      };
      const before = structuredClone(db.committed);

      const attempt = service.confirm(
        USER,
        draft([line({ name: 'Lait' }, 1, Unit.L)]),
      );

      await expect(attempt).rejects.toThrow(ConflictException);
      await expect(attempt).rejects.toThrow(
        "Un ingrédient de cette recette vient d'être créé par une autre demande : réessaie dans un instant",
      );
      expect(db.prisma.$transaction).toHaveBeenCalledTimes(2);
      expect(db.committed).toEqual(before);
      expect(redis.deleteByPrefix).not.toHaveBeenCalled();
    });
  });

  describe('cache des listes', () => {
    it('n’est vidé qu’une fois la transaction validée', async () => {
      const { db, redis, service } = setup();

      await service.confirm(USER, draft([line({ name: 'Lait' }, 1, Unit.L)]));

      // La recette était déjà enregistrée au moment où le cache a été vidé.
      expect(redis.recipesWhenCleared).toEqual([1]);
      expect(db.committed.recipes).toHaveLength(1);
    });

    it('une panne de Redis n’annule pas la recette et ne fait pas échouer la requête', async () => {
      const { db, redis, service } = setup();
      redis.deleteByPrefix.mockRejectedValue(
        Object.assign(new Error('redis://secret@hote'), {
          name: 'ReplyError',
        }),
      );

      const result = await service.confirm(
        USER,
        draft([line({ name: 'Lait' }, 1, Unit.L)]),
      );

      expect(result.title).toBe('Tarte aux pommes');
      expect(db.committed.recipes).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(
        'Cache des recettes non vidé (ReplyError)',
      );
    });
  });

  describe('cache des listes : délai maximal', () => {
    afterEach(() => {
      jest.useRealTimers();
    });

    it('Redis qui ne répond jamais : la réponse part au bout de 2 s, la recette est enregistrée, seul le nom de l’erreur est journalisé', async () => {
      jest.useFakeTimers();
      const { db, redis, service } = setup();
      redis.deleteByPrefix.mockImplementation(
        () => new Promise<void>(() => undefined),
      );
      let settled = false;

      const pending = service
        .confirm(USER, draft([line({ name: 'Lait' }, 1, Unit.L)]))
        .finally(() => {
          settled = true;
        });
      await jest.advanceTimersByTimeAsync(1999);
      expect(settled).toBe(false);
      await jest.advanceTimersByTimeAsync(1);

      const result = await pending;
      expect(result.title).toBe('Tarte aux pommes');
      expect(db.committed.recipes).toHaveLength(1);
      expect(warn).toHaveBeenCalledWith(
        'Cache des recettes non vidé (TimeoutError)',
      );
    });

    it('nettoie le minuteur quand le cache répond à temps', async () => {
      jest.useFakeTimers();
      const { service } = setup();

      await service.confirm(USER, draft([line({ name: 'Lait' }, 1, Unit.L)]));

      expect(jest.getTimerCount()).toBe(0);
      expect(warn).not.toHaveBeenCalled();
    });

    it('nettoie le minuteur quand le cache échoue vite', async () => {
      jest.useFakeTimers();
      const { redis, service } = setup();
      redis.deleteByPrefix.mockRejectedValue(new Error('hors service'));

      await service.confirm(USER, draft([line({ name: 'Lait' }, 1, Unit.L)]));

      expect(jest.getTimerCount()).toBe(0);
    });

    it('une réponse tardive du cache après le délai ne produit aucune erreur non gérée', async () => {
      jest.useFakeTimers();
      const { redis, service } = setup();
      let rejectLate: (reason: Error) => void = () => undefined;
      redis.deleteByPrefix.mockImplementation(
        () =>
          new Promise<void>((_resolve, reject) => {
            rejectLate = reject;
          }),
      );

      const pending = service.confirm(
        USER,
        draft([line({ name: 'Lait' }, 1, Unit.L)]),
      );
      await jest.advanceTimersByTimeAsync(2000);
      await pending;
      rejectLate(new Error('trop tard'));
      await jest.advanceTimersByTimeAsync(0);

      expect(warn).toHaveBeenCalledTimes(1);
    });
  });

  describe('journaux', () => {
    it('ne contiennent ni le titre, ni un nom d’ingrédient, ni l’adresse, ni le message de l’erreur', async () => {
      const { db, service } = setup();
      db.failOnRecipeCreate = new Error('détail interne : Sucre secret');

      await service
        .confirm(
          USER,
          draft([line({ name: 'Sucre secret' }, 1, Unit.G)], {
            title: 'Titre confidentiel',
          }),
        )
        .catch(() => undefined);

      const logged = JSON.stringify(warn.mock.calls);
      expect(logged).toContain('Confirmation d');
      for (const secret of [
        'Titre confidentiel',
        'Sucre secret',
        'SECRET123',
        'recettes.exemple.fr',
        'détail interne',
      ]) {
        expect(logged).not.toContain(secret);
      }
    });
  });
});
