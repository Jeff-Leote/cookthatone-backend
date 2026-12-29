import { Test, TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/services/prisma.service';
import { EmailService } from '../src/email/services/email.service';
import { ipSource } from './support/test-ip';
import {
  CONCURRENT_OPERATION_MESSAGE,
  STOCK_BUSY_MESSAGE,
  STOCK_QUEUE_FULL_MESSAGE,
} from '../src/common/messages';
import {
  isLockWaitTimeout,
  lockUserStock,
  userStockLockKey,
} from '../src/common/concurrency';

// supertest type ses réponses en `any` : un seul cast, centralisé ici.
function body<T>(res: request.Response): T {
  return res.body as T;
}

interface AuthResponse {
  access_token: string;
}
interface EntityId {
  id: string;
}
interface ShoppingListResponse {
  id: string;
  items: { id: string }[];
}
interface ErrorResponse {
  message: string | string[];
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
// Nombre de tours des scénarios qui se répètent : assez pour qu'une
// mise à jour perdue apparaisse, assez peu pour rester rapide.
const ROUNDS = 6;
// Tours du scénario qui mélange tous les écrivains du stock (absence
// d'interblocage).
const MIXED_ROUNDS = 20;

// Écritures de stock d'un même utilisateur sérialisées (#142) : des opérations
// différentes qui touchent le même ingrédient en même temps s'additionnent au
// lieu de s'écraser, sans interblocage, et un utilisateur n'en retarde jamais un
// autre.
describe('Écritures de stock simultanées d’un même utilisateur (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  // Deux instances de l'application sur la même base : la file par utilisateur
  // est propre à chaque instance, seul le verrou de la base les coordonne. Les
  // scénarios de concurrence envoient leurs demandes aux deux.
  let app2: INestApplication<App>;
  let server: App;
  let server2: App;

  const uniqueSuffix = Date.now().toString().slice(-8);
  const makeUser = (label: string) => ({
    email: `e2e-stk-${label}-${uniqueSuffix}@test.local`,
    pseudo: `e2estk${label}${uniqueSuffix}`,
    password: 'motdepasse123',
  });
  const userIds: string[] = [];

  // Le limiteur global tolère 30 requêtes par minute et par IP : chaque requête
  // porte une IP source distincte pour que cette suite ne le déclenche pas.
  const nextIp = ipSource('ecritures-stock-simultanees');
  const as = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'X-Forwarded-For': nextIp(),
  });

  const base = new Date(Date.now() + 120 * MS_PER_DAY);
  const isoDate = (offsetDays: number) =>
    new Date(base.getTime() + offsetDays * MS_PER_DAY)
      .toISOString()
      .slice(0, 10);

  interface Account {
    token: string;
    userId: string;
  }

  async function register(label: string): Promise<Account> {
    const user = makeUser(label);
    await request(server)
      .post('/auth/register')
      .set('X-Forwarded-For', nextIp())
      .send(user)
      .expect(201);
    const row = await prisma.user.update({
      where: { email: user.email },
      data: { emailVerified: true },
      select: { id: true },
    });
    userIds.push(row.id);
    const login = await request(server)
      .post('/auth/login')
      .set('X-Forwarded-For', nextIp())
      .send(user);
    return { token: body<AuthResponse>(login).access_token, userId: row.id };
  }

  let ingredientCount = 0;
  const createIngredient = async (token: string, label: string) => {
    const res = await request(server)
      .post('/ingredients')
      .set(as(token))
      .send({
        name: `${label} stock simultané ${ingredientCount++}`,
        defaultUnit: 'G',
      })
      .expect(201);
    return body<EntityId>(res).id;
  };

  const setStock = async (
    token: string,
    ingredientId: string,
    quantity: number,
  ) => {
    const res = await request(server)
      .post('/stock')
      .set(as(token))
      .send({ ingredientId, quantity, unit: 'G' })
      .expect(201);
    return body<EntityId>(res).id;
  };

  let recipeCount = 0;
  const createRecipe = async (
    token: string,
    ingredients: { ingredientId: string; quantity: number }[],
  ) => {
    const res = await request(server)
      .post('/recipes')
      .set(as(token))
      .send({
        title: `Recette stock simultané ${recipeCount++}`,
        servings: 2,
        ingredients: ingredients.map((line) => ({ ...line, unit: 'G' })),
      })
      .expect(201);
    return body<EntityId>(res).id;
  };

  const plan = async (token: string, recipeId: string, day: number) => {
    const res = await request(server)
      .post('/calendar')
      .set(as(token))
      .send({
        recipeId,
        plannedDate: isoDate(day),
        mealSlot: 'MIDI',
        servings: 2,
      })
      .expect(201);
    return body<EntityId>(res).id;
  };

  // Liste de courses d'un jour, avec tous ses articles cochés.
  const makeList = async (token: string, recipeId: string, day: number) => {
    await plan(token, recipeId, day);
    const generated = await request(server)
      .post('/shopping/generate')
      .set(as(token))
      .send({ periodStart: isoDate(day), periodEnd: isoDate(day) })
      .expect(201);
    const list = body<ShoppingListResponse[]>(generated)[0];
    for (const item of list.items) {
      await request(server)
        .patch(`/shopping/${list.id}/items/${item.id}`)
        .set(as(token))
        .send({ checked: true })
        .expect(200);
    }
    return list.id;
  };

  type Instance = 0 | 1;
  const via = (instance: Instance) => (instance === 0 ? server : server2);
  const alternate = (index: number): Instance => (index % 2 === 0 ? 0 : 1);

  const validateMeal = (
    token: string,
    entryId: string,
    done: boolean,
    instance: Instance = 0,
  ) =>
    request(via(instance))
      .patch(`/calendar/${entryId}/validate`)
      .set(as(token))
      .send({ done });
  const validateList = (
    token: string,
    listId: string,
    instance: Instance = 0,
  ) =>
    request(via(instance)).post(`/shopping/${listId}/validate`).set(as(token));
  const unvalidateList = (
    token: string,
    listId: string,
    instance: Instance = 0,
  ) =>
    request(via(instance))
      .post(`/shopping/${listId}/unvalidate`)
      .set(as(token));
  const updateStock = (
    token: string,
    stockId: string,
    quantity: number,
    instance: Instance = 0,
  ) =>
    request(via(instance))
      .patch(`/stock/${stockId}`)
      .set(as(token))
      .send({ quantity });

  const stockOf = async (userId: string) => {
    const rows = await prisma.stock.findMany({ where: { userId } });
    return new Map(rows.map((row) => [row.ingredientId, row.quantity]));
  };
  const quantityOf = async (userId: string, ingredientId: string) =>
    (await stockOf(userId)).get(ingredientId);

  const consumptionsOf = async (entryId: string) => {
    const rows = await prisma.calendarEntryConsumption.findMany({
      where: { calendarEntryId: entryId },
    });
    return new Map(rows.map((row) => [row.ingredientId, row.quantity]));
  };

  const statuses = (responses: request.Response[]) =>
    responses.map((res) => res.status).sort((a, b) => a - b);

  // Force l'entrelacement le plus défavorable : une transaction extérieure
  // verrouille la ligne de stock, les demandes sont envoyées et lisent toutes le
  // stock avant que la moindre écriture ne soit possible, puis la ligne est
  // libérée. Sans verrou d'utilisateur, chacune écrit alors une valeur calculée
  // sur une lecture périmée ; avec, la seconde n'a pas encore lu le stock. Le
  // délai ne sert qu'à laisser les lectures se faire : le résultat attendu est
  // exact quel qu'il soit.
  const withCrossedReads = async <T>(
    userId: string,
    ingredientId: string,
    send: () => Promise<T>,
  ): Promise<T> => {
    let open!: () => void;
    const gate = new Promise<void>((resolve) => {
      open = resolve;
    });
    let acquired!: () => void;
    const ready = new Promise<void>((resolve) => {
      acquired = resolve;
    });
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.stock.update({
          where: { userId_ingredientId: { userId, ingredientId } },
          data: { quantity: { increment: 0 } },
        });
        acquired();
        await gate;
      },
      { timeout: 30000 },
    );
    await Promise.race([ready, holder]);
    const pending = send();
    await new Promise((resolve) => setTimeout(resolve, 300));
    open();
    await holder;
    return pending;
  };

  // Aucun interblocage ni conflit : la base n'a annulé aucune transaction.
  const expectNoConcurrencyFailure = (responses: request.Response[]) => {
    for (const res of responses) {
      expect(res.status).toBeLessThan(400);
      expect(JSON.stringify(res.body)).not.toContain(
        CONCURRENT_OPERATION_MESSAGE,
      );
    }
  };

  const createInstance = async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(EmailService)
      .useValue({
        sendVerificationEmail: () => Promise.resolve(),
        sendInsufficientStockEmail: () => Promise.resolve(),
      })
      .compile();

    const nestApp =
      moduleFixture.createNestApplication<NestExpressApplication>();
    // Même réglage qu'en production : l'IP est lue dans X-Forwarded-For.
    nestApp.set('trust proxy', 1);
    nestApp.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    // Serveur démarré une fois pour toutes : sans cela, supertest l'ouvre pour
    // la première requête puis le referme dès qu'elle se termine, et les autres
    // requêtes d'une rafale encore en cours reçoivent `ECONNRESET`.
    await nestApp.listen(0, '127.0.0.1');
    return nestApp as INestApplication<App>;
  };

  beforeAll(async () => {
    app = await createInstance();
    app2 = await createInstance();
    server = app.getHttpServer();
    server2 = app2.getHttpServer();
    prisma = app.get(PrismaService);
  });

  afterAll(async () => {
    // Si `beforeAll` a échoué avant l'initialisation, on laisse paraître
    // l'erreur d'origine plutôt que d'en ajouter une au nettoyage.
    if (prisma && userIds.length > 0) {
      // Les ingrédients sont protégés par ON DELETE RESTRICT : on vide les
      // tables qui les référencent avant de supprimer les utilisateurs.
      await prisma.calendarEntry.deleteMany({
        where: { userId: { in: userIds } },
      });
      await prisma.shoppingItem.deleteMany({
        where: { list: { userId: { in: userIds } } },
      });
      await prisma.recipeIngredient.deleteMany({
        where: { recipe: { userId: { in: userIds } } },
      });
      await prisma.stock.deleteMany({ where: { userId: { in: userIds } } });
      await prisma.user.deleteMany({ where: { id: { in: userIds } } });
    }
    if (app2) {
      await app2.close();
    }
    if (app) {
      await app.close();
    }
  });

  describe('deux repas différents qui consomment le même ingrédient', () => {
    const PAIRS = 5;
    let account: Account;
    let flourId: string;
    let sugarId: string;
    let entries: string[];

    beforeAll(async () => {
      account = await register('repas');
      flourId = await createIngredient(account.token, 'Farine');
      sugarId = await createIngredient(account.token, 'Sucre');
      await setStock(account.token, flourId, 5000);
      await setStock(account.token, sugarId, 5000);
      // Les deux recettes listent leurs ingrédients dans l'ordre inverse.
      const first = await createRecipe(account.token, [
        { ingredientId: flourId, quantity: 200 },
        { ingredientId: sugarId, quantity: 100 },
      ]);
      const second = await createRecipe(account.token, [
        { ingredientId: sugarId, quantity: 50 },
        { ingredientId: flourId, quantity: 150 },
      ]);
      entries = [];
      for (let pair = 0; pair < PAIRS; pair++) {
        entries.push(await plan(account.token, first, pair * 2));
        entries.push(await plan(account.token, second, pair * 2 + 1));
      }
    });

    it(`${PAIRS} paires de repas validées en même temps retirent la somme exacte des déductions, puis la restituent`, async () => {
      for (let round = 0; round < 3; round++) {
        const validated = await Promise.all(
          entries.map((id, index) =>
            validateMeal(account.token, id, true, alternate(index)),
          ),
        );
        expect(statuses(validated)).toEqual(
          Array<number>(entries.length).fill(200),
        );
        // 5 × (200 + 150) de farine, 5 × (100 + 50) de sucre.
        expect(await stockOf(account.userId)).toEqual(
          new Map([
            [flourId, 5000 - PAIRS * 350],
            [sugarId, 5000 - PAIRS * 150],
          ]),
        );
        for (const [index, id] of entries.entries()) {
          expect(await consumptionsOf(id)).toEqual(
            index % 2 === 0
              ? new Map([
                  [flourId, 200],
                  [sugarId, 100],
                ])
              : new Map([
                  [flourId, 150],
                  [sugarId, 50],
                ]),
          );
        }

        const undone = await Promise.all(
          entries.map((id, index) =>
            validateMeal(account.token, id, false, alternate(index)),
          ),
        );
        expect(statuses(undone)).toEqual(
          Array<number>(entries.length).fill(200),
        );
        expect(await stockOf(account.userId)).toEqual(
          new Map([
            [flourId, 5000],
            [sugarId, 5000],
          ]),
        );
      }
    });
  });

  describe('un repas et une liste de courses sur le même ingrédient', () => {
    let account: Account;
    let milkId: string;
    let mealId: string;
    let listId: string;

    beforeAll(async () => {
      account = await register('liste');
      milkId = await createIngredient(account.token, 'Lait');
      await setStock(account.token, milkId, 200);
      // La liste achète 200 (besoin de 400, 200 en stock) ; le repas en
      // consomme 150, que le stock soit déjà complété ou non.
      const listRecipe = await createRecipe(account.token, [
        { ingredientId: milkId, quantity: 400 },
      ]);
      listId = await makeList(account.token, listRecipe, 10);
      const mealRecipe = await createRecipe(account.token, [
        { ingredientId: milkId, quantity: 150 },
      ]);
      mealId = await plan(account.token, mealRecipe, 0);
    });

    it('la validation simultanée des deux laisse 200 + 200 − 150, puis la dévalidation simultanée rend 200', async () => {
      for (let round = 0; round < ROUNDS; round++) {
        const [list, meal] = await withCrossedReads(
          account.userId,
          milkId,
          () =>
            Promise.all([
              validateList(account.token, listId, 0),
              validateMeal(account.token, mealId, true, 1),
            ]),
        );
        expect([list.status, meal.status]).toEqual([201, 200]);
        expect(await quantityOf(account.userId, milkId)).toBe(250);

        const [unlist, unmeal] = await withCrossedReads(
          account.userId,
          milkId,
          () =>
            Promise.all([
              unvalidateList(account.token, listId, 0),
              validateMeal(account.token, mealId, false, 1),
            ]),
        );
        expect([unlist.status, unmeal.status]).toEqual([201, 200]);
        expect(await quantityOf(account.userId, milkId)).toBe(200);
      }
    });
  });

  describe('une modification manuelle du stock et un repas', () => {
    let account: Account;
    let riceId: string;
    let mealId: string;

    beforeAll(async () => {
      account = await register('manuel');
      riceId = await createIngredient(account.token, 'Riz');
      await setStock(account.token, riceId, 500);
      const recipe = await createRecipe(account.token, [
        { ingredientId: riceId, quantity: 200 },
      ]);
      mealId = await plan(account.token, recipe, 0);
    });

    // État de départ des tours : repas non validé, 500 en stock.
    const reset = async () => {
      await prisma.calendarEntryConsumption.deleteMany({
        where: { calendarEntryId: mealId },
      });
      await prisma.calendarEntry.update({
        where: { id: mealId },
        data: { done: false, actualRecipeId: null, validatedAt: null },
      });
      await prisma.stock.deleteMany({ where: { userId: account.userId } });
      return setStock(account.token, riceId, 500);
    };

    it('une saisie à 1000 et la validation donnent l’un des deux ordres possibles, jamais une valeur périmée', async () => {
      for (let round = 0; round < ROUNDS; round++) {
        const stockId = await reset();

        const [edit, meal] = await withCrossedReads(
          account.userId,
          riceId,
          () =>
            Promise.all([
              updateStock(account.token, stockId, 1000, 0),
              validateMeal(account.token, mealId, true, 1),
            ]),
        );

        expect([edit.status, meal.status]).toEqual([200, 200]);
        // Saisie puis repas : 1000 − 200. Repas puis saisie : 1000.
        expect([800, 1000]).toContain(await quantityOf(account.userId, riceId));
        expect(await consumptionsOf(mealId)).toEqual(new Map([[riceId, 200]]));
      }
    });

    it('une suppression du stock et la validation aboutissent sans conflit, la ligne est supprimée', async () => {
      for (let round = 0; round < ROUNDS; round++) {
        const stockId = await reset();

        const responses = await withCrossedReads(account.userId, riceId, () =>
          Promise.all([
            request(server).delete(`/stock/${stockId}`).set(as(account.token)),
            validateMeal(account.token, mealId, true, 1),
          ]),
        );

        expectNoConcurrencyFailure(responses);
        expect(await quantityOf(account.userId, riceId)).toBeUndefined();
      }
    });
  });

  describe('un changement d’unité d’ingrédient et un repas', () => {
    let account: Account;
    let beansId: string;
    let mealId: string;

    beforeAll(async () => {
      account = await register('unite');
      beansId = await createIngredient(account.token, 'Haricots');
      const recipe = await createRecipe(account.token, [
        { ingredientId: beansId, quantity: 200 },
      ]);
      mealId = await plan(account.token, recipe, 0);
    });

    it('le stock converti garde la consommation du repas quel que soit l’ordre', async () => {
      for (let round = 0; round < ROUNDS; round++) {
        await prisma.calendarEntryConsumption.deleteMany({
          where: { calendarEntryId: mealId },
        });
        await prisma.calendarEntry.update({
          where: { id: mealId },
          data: { done: false, actualRecipeId: null, validatedAt: null },
        });
        await prisma.stock.deleteMany({ where: { userId: account.userId } });
        await prisma.ingredient.update({
          where: { id: beansId },
          data: { defaultUnit: 'G' },
        });
        await setStock(account.token, beansId, 500);

        const [unit, meal] = await withCrossedReads(
          account.userId,
          beansId,
          () =>
            Promise.all([
              request(server)
                .patch(`/ingredients/${beansId}`)
                .set(as(account.token))
                .send({ defaultUnit: 'KG' }),
              validateMeal(account.token, mealId, true, 1),
            ]),
        );

        expect([unit.status, meal.status]).toEqual([200, 200]);
        // 500 g − 200 g = 0,3 kg, que la conversion passe avant ou après.
        const row = await prisma.stock.findFirstOrThrow({
          where: { userId: account.userId, ingredientId: beansId },
        });
        expect(row.unit).toBe('KG');
        expect(row.quantity).toBeCloseTo(0.3, 6);
      }
    });
  });

  describe('tous les écrivains du stock en même temps', () => {
    let account: Account;
    let flourId: string;
    let sugarId: string;
    let meals: { id: string; lines: Map<string, number> }[];
    let listId: string;
    const listQuantities = new Map<string, number>();
    let stockIds: string[];

    beforeAll(async () => {
      account = await register('mixte');
      flourId = await createIngredient(account.token, 'Farine mixte');
      sugarId = await createIngredient(account.token, 'Sucre mixte');
      // Recettes à l'ordre d'ingrédients inversé, trois repas dessus.
      const first = await createRecipe(account.token, [
        { ingredientId: flourId, quantity: 100 },
        { ingredientId: sugarId, quantity: 50 },
      ]);
      const second = await createRecipe(account.token, [
        { ingredientId: sugarId, quantity: 80 },
        { ingredientId: flourId, quantity: 120 },
      ]);
      meals = [
        {
          id: await plan(account.token, first, 0),
          lines: new Map([
            [flourId, 100],
            [sugarId, 50],
          ]),
        },
        {
          id: await plan(account.token, second, 1),
          lines: new Map([
            [flourId, 120],
            [sugarId, 80],
          ]),
        },
        {
          id: await plan(account.token, first, 2),
          lines: new Map([
            [flourId, 100],
            [sugarId, 50],
          ]),
        },
      ];
      // La liste est générée sans stock : elle achète tout son besoin.
      const listRecipe = await createRecipe(account.token, [
        { ingredientId: sugarId, quantity: 150 },
        { ingredientId: flourId, quantity: 300 },
      ]);
      listId = await makeList(account.token, listRecipe, 10);
      listQuantities.set(flourId, 300);
      listQuantities.set(sugarId, 150);
      stockIds = [
        await setStock(account.token, flourId, 100000),
        await setStock(account.token, sugarId, 100000),
      ];
    });

    it(`${MIXED_ROUNDS} tours de trois repas, d’une liste et de deux saisies manuelles : aucun interblocage, aucune erreur`, async () => {
      for (let round = 0; round < MIXED_ROUNDS; round++) {
        const done = round % 2 === 0;

        const responses = await Promise.all([
          ...meals.map((meal, index) =>
            validateMeal(account.token, meal.id, done, alternate(index)),
          ),
          done
            ? validateList(account.token, listId, 1)
            : unvalidateList(account.token, listId, 1),
          updateStock(account.token, stockIds[0], 50000 + round, 0),
          updateStock(account.token, stockIds[1], 60000 + round, 1),
        ]);

        expectNoConcurrencyFailure(responses);
        // L'état de chaque opération est celui d'une exécution complète.
        for (const meal of meals) {
          expect(await consumptionsOf(meal.id)).toEqual(
            done ? meal.lines : new Map(),
          );
        }
        const items = await prisma.shoppingItem.findMany({
          where: { listId },
        });
        for (const item of items) {
          expect(item.purchasedQuantity).toBe(
            done ? listQuantities.get(item.ingredientId) : 0,
          );
        }
        for (const quantity of (await stockOf(account.userId)).values()) {
          expect(quantity).toBeGreaterThan(0);
        }
      }
    });
  });

  // Une transaction extérieure tient le verrou de l'utilisateur : chaque
  // écrivain doit attendre sa libération, sans rien modifier avant. Preuve
  // directe que chaque chemin prend le verrou, indépendante du hasard.
  describe('chaque écrivain du stock attend le verrou de l’utilisateur', () => {
    let account: Account;
    let other: Account;

    beforeAll(async () => {
      account = await register('verrou');
      other = await register('autre');
    });

    // Tient le verrou de l'utilisateur dans une transaction, jusqu'à `release`.
    const holdLock = async (userId: string) => {
      let open!: () => void;
      const gate = new Promise<void>((resolve) => {
        open = resolve;
      });
      let acquired!: () => void;
      const ready = new Promise<void>((resolve) => {
        acquired = resolve;
      });
      const holder = prisma.$transaction(
        async (tx) => {
          await lockUserStock(tx, userId);
          acquired();
          await gate;
        },
        { timeout: 30000 },
      );
      await Promise.race([ready, holder]);
      return {
        release: async () => {
          open();
          await holder;
        },
      };
    };

    // Transactions en attente, ou tenant, le verrou de cet utilisateur.
    const lockCount = async (userId: string, granted: boolean) => {
      const key = userStockLockKey(userId);
      const rows = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_locks
        WHERE locktype = 'advisory' AND granted = ${granted}
          AND ((classid::bigint << 32) | objid::bigint) = hashtextextended(${key}, 0)`;
      return rows[0].n;
    };
    const waitForWaiters = async (userId: string, expected: number) => {
      for (let attempt = 0; attempt < 500; attempt++) {
        if ((await lockCount(userId, false)) >= expected) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('Aucune demande en attente du verrou');
    };

    // Suit l'avancement d'une requête déjà lancée.
    const track = (pending: request.Test) => {
      const state = { done: false };
      const response = pending.then((res) => {
        state.done = true;
        return res;
      });
      return { state, response };
    };

    interface Scenario {
      name: string;
      status: number;
      // Prépare l'état puis rend la requête à envoyer, l'ingrédient suivi, la
      // quantité en stock avant et celle attendue après.
      prepare: () => Promise<{
        send: () => request.Test;
        ingredientId: string;
        before: number | undefined;
        after: number | undefined;
      }>;
    }

    // Un ingrédient avec 500 g en stock et un repas de 200 g.
    const withMeal = async (day: number, validated: boolean) => {
      const ingredientId = await createIngredient(account.token, 'Test verrou');
      await setStock(account.token, ingredientId, 500);
      const recipe = await createRecipe(account.token, [
        { ingredientId, quantity: 200 },
      ]);
      const entryId = await plan(account.token, recipe, day);
      if (validated) {
        await validateMeal(account.token, entryId, true).expect(200);
      }
      return { ingredientId, entryId };
    };
    // Un ingrédient avec 200 g en stock et une liste qui en achète 200.
    const withList = async (day: number, validated: boolean) => {
      const ingredientId = await createIngredient(account.token, 'Test liste');
      await setStock(account.token, ingredientId, 200);
      const recipe = await createRecipe(account.token, [
        { ingredientId, quantity: 400 },
      ]);
      const listId = await makeList(account.token, recipe, day);
      if (validated) {
        await validateList(account.token, listId).expect(201);
      }
      return { ingredientId, listId };
    };

    const scenarios: Scenario[] = [
      {
        name: 'validation d’un repas',
        status: 200,
        prepare: async () => {
          const { ingredientId, entryId } = await withMeal(30, false);
          return {
            send: () => validateMeal(account.token, entryId, true),
            ingredientId,
            before: 500,
            after: 300,
          };
        },
      },
      {
        name: 'dévalidation d’un repas',
        status: 200,
        prepare: async () => {
          const { ingredientId, entryId } = await withMeal(31, true);
          return {
            send: () => validateMeal(account.token, entryId, false),
            ingredientId,
            before: 300,
            after: 500,
          };
        },
      },
      {
        name: 'validation d’une liste de courses',
        status: 201,
        prepare: async () => {
          const { ingredientId, listId } = await withList(40, false);
          return {
            send: () => validateList(account.token, listId),
            ingredientId,
            before: 200,
            after: 400,
          };
        },
      },
      {
        name: 'dévalidation d’une liste de courses',
        status: 201,
        prepare: async () => {
          const { ingredientId, listId } = await withList(50, true);
          return {
            send: () => unvalidateList(account.token, listId),
            ingredientId,
            before: 400,
            after: 200,
          };
        },
      },
      {
        name: 'création de stock',
        status: 201,
        prepare: async () => {
          const ingredientId = await createIngredient(
            account.token,
            'Création',
          );
          return {
            send: () =>
              request(server)
                .post('/stock')
                .set(as(account.token))
                .send({ ingredientId, quantity: 100, unit: 'G' }),
            ingredientId,
            before: undefined,
            after: 100,
          };
        },
      },
      {
        name: 'modification de stock',
        status: 200,
        prepare: async () => {
          const ingredientId = await createIngredient(
            account.token,
            'Modification',
          );
          const stockId = await setStock(account.token, ingredientId, 500);
          return {
            send: () => updateStock(account.token, stockId, 700),
            ingredientId,
            before: 500,
            after: 700,
          };
        },
      },
      {
        name: 'suppression de stock',
        status: 204,
        prepare: async () => {
          const ingredientId = await createIngredient(
            account.token,
            'Suppression',
          );
          const stockId = await setStock(account.token, ingredientId, 500);
          return {
            send: () =>
              request(server)
                .delete(`/stock/${stockId}`)
                .set(as(account.token)),
            ingredientId,
            before: 500,
            after: undefined,
          };
        },
      },
      {
        name: 'changement d’unité d’un ingrédient',
        status: 200,
        prepare: async () => {
          const ingredientId = await createIngredient(account.token, 'Unité');
          await setStock(account.token, ingredientId, 500);
          return {
            send: () =>
              request(server)
                .patch(`/ingredients/${ingredientId}`)
                .set(as(account.token))
                .send({ defaultUnit: 'KG' }),
            ingredientId,
            before: 500,
            after: 0.5,
          };
        },
      },
    ];

    it.each(scenarios)(
      '$name : attend la libération du verrou, puis aboutit',
      async ({ status, prepare }) => {
        const { send, ingredientId, before, after } = await prepare();
        const lock = await holdLock(account.userId);
        let released = false;
        try {
          const { state, response } = track(send());
          await waitForWaiters(account.userId, 1);

          // La demande est en attente et n'a rien modifié.
          expect(state.done).toBe(false);
          expect(await quantityOf(account.userId, ingredientId)).toBe(before);

          await lock.release();
          released = true;
          const res = await response;
          expect(res.status).toBe(status);
          const finalQuantity = await quantityOf(account.userId, ingredientId);
          if (after === undefined) {
            expect(finalQuantity).toBeUndefined();
          } else {
            expect(finalQuantity).toBeCloseTo(after, 6);
          }
        } finally {
          if (!released) {
            await lock.release();
          }
        }
        expect(await lockCount(account.userId, true)).toBe(0);
        expect(await lockCount(account.userId, false)).toBe(0);
      },
    );

    it('le verrou d’un utilisateur ne retarde ni ses lectures ni un autre utilisateur', async () => {
      const ingredientId = await createIngredient(account.token, 'Écritures');
      const stockId = await setStock(account.token, ingredientId, 500);
      const otherIngredient = await createIngredient(other.token, 'Voisin');
      const otherStockId = await setStock(other.token, otherIngredient, 500);
      const otherRecipe = await createRecipe(other.token, [
        { ingredientId: otherIngredient, quantity: 200 },
      ]);
      const otherMeal = await plan(other.token, otherRecipe, 0);

      const quantities = [600, 700, 800, 900];
      const lock = await holdLock(account.userId);
      const waiting = quantities.map((quantity) =>
        track(updateStock(account.token, stockId, quantity)),
      );
      try {
        // Une seule demande attend le verrou dans sa transaction ; les trois
        // autres attendent dans la file, sans connexion ni attente côté base.
        await waitForWaiters(account.userId, 1);
        expect(await lockCount(account.userId, false)).toBe(1);

        // Tant que le verrou est tenu : l'autre utilisateur valide un repas et
        // modifie son stock, le premier lit son stock. Ces `await` ne rendent
        // la main que si rien n'est bloqué.
        const meal = await validateMeal(other.token, otherMeal, true);
        const edit = await updateStock(other.token, otherStockId, 450);
        const read = await request(server).get('/stock').set(as(account.token));
        expect([meal.status, edit.status, read.status]).toEqual([
          200, 200, 200,
        ]);
        expect(waiting.every(({ state }) => !state.done)).toBe(true);
        expect(await quantityOf(account.userId, ingredientId)).toBe(500);
      } finally {
        await lock.release();
      }

      const settled = await Promise.all(
        waiting.map(({ response }) => response),
      );
      expect(statuses(settled)).toEqual([200, 200, 200, 200]);
      expect(quantities).toContain(
        await quantityOf(account.userId, ingredientId),
      );
      expect(await quantityOf(other.userId, otherIngredient)).toBe(450);
    });

    const waitUntil = async (condition: () => boolean) => {
      for (let attempt = 0; attempt < 500; attempt++) {
        if (condition()) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      throw new Error('Condition jamais atteinte');
    };

    it('un utilisateur qui dépasse sa file reçoit un refus propre (429) sans écriture partielle ; les demandes acceptées sont exactes et un autre utilisateur n’est pas ralenti', async () => {
      const ingredientId = await createIngredient(account.token, 'File');
      await setStock(account.token, ingredientId, 5000);
      const recipe = await createRecipe(account.token, [
        { ingredientId, quantity: 100 },
      ]);
      const meals: string[] = [];
      for (let day = 0; day < 8; day++) {
        meals.push(await plan(account.token, recipe, 60 + day));
      }
      const otherIngredient = await createIngredient(
        other.token,
        'Voisin file',
      );
      await setStock(other.token, otherIngredient, 500);
      const otherRecipe = await createRecipe(other.token, [
        { ingredientId: otherIngredient, quantity: 200 },
      ]);
      const otherMeal = await plan(other.token, otherRecipe, 70);

      // Le verrou est tenu : la première demande attend dans sa transaction,
      // quatre autres attendent dans la file (sans connexion), les trois
      // dernières sont refusées sur-le-champ.
      const lock = await holdLock(account.userId);
      const sent = meals.map((id) =>
        track(validateMeal(account.token, id, true)),
      );
      try {
        await waitUntil(
          () => sent.filter(({ state }) => state.done).length === 3,
        );
        // Un autre utilisateur écrit pendant ce temps, sans attendre.
        const neighbour = await validateMeal(other.token, otherMeal, true);
        expect(neighbour.status).toBe(200);
      } finally {
        await lock.release();
      }

      const responses = await Promise.all(sent.map(({ response }) => response));
      expect(statuses(responses)).toEqual([
        200, 200, 200, 200, 200, 429, 429, 429,
      ]);
      for (const [index, res] of responses.entries()) {
        const entry = await prisma.calendarEntry.findUniqueOrThrow({
          where: { id: meals[index] },
        });
        if (res.status === 429) {
          expect(res.headers['retry-after']).toBe('2');
          expect(body<ErrorResponse>(res).message).toBe(
            STOCK_QUEUE_FULL_MESSAGE,
          );
          // Refus : aucune écriture, ni repas validé ni consommation.
          expect(entry.done).toBe(false);
          expect((await consumptionsOf(meals[index])).size).toBe(0);
        } else {
          expect(entry.done).toBe(true);
          expect(await consumptionsOf(meals[index])).toEqual(
            new Map([[ingredientId, 100]]),
          );
        }
      }
      // Cinq repas acceptés : 5 × 100 retirés, ni plus ni moins.
      expect(await quantityOf(account.userId, ingredientId)).toBe(4500);
      expect(await lockCount(account.userId, true)).toBe(0);
    });

    it('une rafale de 25 écritures d’un même utilisateur : chacune acceptée ou refusée proprement, jamais d’erreur 500', async () => {
      const ingredientId = await createIngredient(account.token, 'Rafale');
      const stockId = await setStock(account.token, ingredientId, 500);
      const quantities = Array.from({ length: 25 }, (_, index) => 1000 + index);

      const responses = await Promise.all(
        quantities.map((quantity) =>
          updateStock(account.token, stockId, quantity),
        ),
      );

      const accepted = responses.filter((res) => res.status === 200);
      for (const res of responses) {
        expect([200, 429]).toContain(res.status);
        if (res.status === 429) {
          expect(res.headers['retry-after']).toBe('2');
        }
      }
      expect(accepted.length).toBeGreaterThan(0);
      // Le stock est la valeur d'une demande acceptée, jamais d'une refusée.
      const acceptedQuantities = accepted.map(
        (res) => body<{ quantity: number }>(res).quantity,
      );
      expect(acceptedQuantities).toContain(
        await quantityOf(account.userId, ingredientId),
      );
      // La file est vide : l'écriture suivante passe aussitôt.
      await updateStock(account.token, stockId, 777).expect(200);
      expect(await quantityOf(account.userId, ingredientId)).toBe(777);
      expect(await lockCount(account.userId, true)).toBe(0);
    });

    it('un verrou tenu trop longtemps : 503 avec Retry-After sans rien écrire, puis tout repart', async () => {
      const ingredientId = await createIngredient(account.token, 'Délai');
      const otherIngredientId = await createIngredient(
        account.token,
        'Délai 2',
      );
      await setStock(account.token, ingredientId, 500);
      const otherStockId = await setStock(
        account.token,
        otherIngredientId,
        500,
      );
      const recipe = await createRecipe(account.token, [
        { ingredientId, quantity: 200 },
      ]);
      const mealId = await plan(account.token, recipe, 80);

      // Deux demandes sur deux instances (donc deux files) attendent en même
      // temps un verrou que personne ne rend avant le délai.
      const lock = await holdLock(account.userId);
      let responses: request.Response[];
      try {
        responses = await Promise.all([
          validateMeal(account.token, mealId, true, 0),
          updateStock(account.token, otherStockId, 900, 1),
        ]);
      } finally {
        await lock.release();
      }

      for (const res of responses) {
        expect(res.status).toBe(503);
        expect(res.headers['retry-after']).toBe('2');
        expect(body<ErrorResponse>(res).message).toBe(STOCK_BUSY_MESSAGE);
      }
      // Rien n'a été écrit : repas non validé, aucune consommation, stocks intacts.
      const entry = await prisma.calendarEntry.findUniqueOrThrow({
        where: { id: mealId },
      });
      expect(entry.done).toBe(false);
      expect(entry.validatedAt).toBeNull();
      expect((await consumptionsOf(mealId)).size).toBe(0);
      expect(await quantityOf(account.userId, ingredientId)).toBe(500);
      expect(await quantityOf(account.userId, otherIngredientId)).toBe(500);
      expect(await lockCount(account.userId, true)).toBe(0);
      expect(await lockCount(account.userId, false)).toBe(0);

      // Verrou rendu : les mêmes demandes aboutissent.
      await validateMeal(account.token, mealId, true).expect(200);
      await updateStock(account.token, otherStockId, 900).expect(200);
      expect(await quantityOf(account.userId, ingredientId)).toBe(300);
      expect(await quantityOf(account.userId, otherIngredientId)).toBe(900);
      expect(await lockCount(account.userId, true)).toBe(0);
    }, 30000);

    it('chaque attente de verrou expirée rend sa connexion au pool', async () => {
      const lock = await holdLock(account.userId);
      let outcomes: PromiseSettledResult<void>[];
      try {
        // 30 transactions pour un pool de 10 connexions, chacune échoue au
        // bout de 100 ms d'attente.
        outcomes = await Promise.allSettled(
          Array.from({ length: 30 }, () =>
            prisma.$transaction(
              async (tx) => {
                await tx.$queryRaw`SELECT set_config('lock_timeout', ${'100ms'}, true)::text`;
                await lockUserStock(tx, account.userId);
              },
              { timeout: 10000 },
            ),
          ),
        );
      } finally {
        await lock.release();
      }

      for (const outcome of outcomes) {
        expect(outcome.status).toBe('rejected');
        expect(
          isLockWaitTimeout((outcome as PromiseRejectedResult).reason),
        ).toBe(true);
      }
      // Si une seule connexion était restée prise, ces 30 requêtes (plus que
      // le pool) ne se termineraient pas.
      const rows = await Promise.all(
        Array.from(
          { length: 30 },
          () => prisma.$queryRaw`SELECT 1::int AS one`,
        ),
      );
      expect(rows).toHaveLength(30);
    });

    it('le verrou est libéré même quand l’opération échoue', async () => {
      const ingredientId = await createIngredient(account.token, 'Doublon');
      await setStock(account.token, ingredientId, 100);

      const duplicate = await request(server)
        .post('/stock')
        .set(as(account.token))
        .send({ ingredientId, quantity: 100, unit: 'G' });

      expect(duplicate.status).toBe(409);
      expect(body<ErrorResponse>(duplicate).message).toBe(
        'Cet ingrédient est déjà en stock',
      );
      expect(await lockCount(account.userId, true)).toBe(0);
      expect(await lockCount(account.userId, false)).toBe(0);
    });
  });
});
