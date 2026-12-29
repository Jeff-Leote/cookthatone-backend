import { Test, TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { PrismaService } from '../src/prisma/services/prisma.service';
import { EmailService } from '../src/email/services/email.service';
import { ipSource } from './support/test-ip';

// supertest type ses réponses en `any` : un seul cast, centralisé ici.
function body<T>(res: request.Response): T {
  return res.body as T;
}

interface AuthResponse {
  access_token: string;
}
interface ErrorResponse {
  message: string | string[];
}
interface EntityId {
  id: string;
}
interface ShoppingListResponse {
  id: string;
  items: { id: string; quantityNeeded: number; quantityInStock: number }[];
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
// Nombre de demandes envoyées en même temps : assez pour qu'elles se croisent
// à coup sûr, sans dépasser le nombre de connexions du pool de la base.
const PARALLEL = 5;

// Validation et dévalidation sûres face à des demandes simultanées (#141) :
// l'état final est celui d'une seule demande, jamais un stock crédité ou
// débité plusieurs fois.
describe('Validation simultanée : repas et listes de courses (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let server: App;

  const uniqueSuffix = Date.now().toString().slice(-8);
  const makeUser = (label: string) => ({
    email: `e2e-conc-${label}-${uniqueSuffix}@test.local`,
    pseudo: `e2econc${label}${uniqueSuffix}`,
    password: 'motdepasse123',
  });
  const user1 = makeUser('a');
  const user2 = makeUser('b');
  const user3 = makeUser('c');
  const tokens: Record<string, string> = {};

  // Le limiteur global tolère 30 requêtes par minute et par IP : chaque requête
  // porte une IP source distincte pour que cette suite ne le déclenche pas.
  const nextIp = ipSource('validation-concurrente');
  const as = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'X-Forwarded-For': nextIp(),
  });

  const base = new Date(Date.now() + 60 * MS_PER_DAY);
  const isoDate = (offsetDays: number) =>
    new Date(base.getTime() + offsetDays * MS_PER_DAY)
      .toISOString()
      .slice(0, 10);

  let userId1: string;
  let userId2: string;
  let userId3: string | undefined;
  let flourId: string;
  let sugarId: string;
  let semolinaId: string;
  let recipeId: string;
  let semolinaRecipeId: string;

  async function register(user: ReturnType<typeof makeUser>) {
    await request(server).post('/auth/register').send(user).expect(201);
    await prisma.user.update({
      where: { email: user.email },
      data: { emailVerified: true },
    });
    const login = await request(server).post('/auth/login').send(user);
    return body<AuthResponse>(login).access_token;
  }

  const createIngredient = async (token: string, name: string) => {
    const res = await request(server)
      .post('/ingredients')
      .set(as(token))
      .send({ name, defaultUnit: 'G' })
      .expect(201);
    return body<EntityId>(res).id;
  };

  const setStock = (token: string, ingredientId: string, quantity: number) =>
    request(server)
      .post('/stock')
      .set(as(token))
      .send({ ingredientId, quantity, unit: 'G' })
      .expect(201);

  const createRecipe = async (
    token: string,
    title: string,
    ingredients: { ingredientId: string; quantity: number; unit: string }[],
  ) => {
    const res = await request(server)
      .post('/recipes')
      .set(as(token))
      .send({ title, servings: 2, ingredients })
      .expect(201);
    return body<EntityId>(res).id;
  };

  const plan = async (token: string, recipe: string, day: number) => {
    const res = await request(server)
      .post('/calendar')
      .set(as(token))
      .send({
        recipeId: recipe,
        plannedDate: isoDate(day),
        mealSlot: 'MIDI',
        servings: 2,
      })
      .expect(201);
    return body<EntityId>(res).id;
  };

  const validateMeal = (token: string, entryId: string, done: boolean) =>
    request(server)
      .patch(`/calendar/${entryId}/validate`)
      .set(as(token))
      .send({ done });

  // Lance `count` demandes en même temps et rend leurs réponses.
  const inParallel = (count: number, send: () => request.Test) =>
    Promise.all(Array.from({ length: count }, () => send()));

  const stockOf = async (userId: string) => {
    const rows = await prisma.stock.findMany({ where: { userId } });
    return new Map(rows.map((row) => [row.ingredientId, row.quantity]));
  };

  const consumptionsOf = async (entryId: string) => {
    const rows = await prisma.calendarEntryConsumption.findMany({
      where: { calendarEntryId: entryId },
    });
    return new Map(rows.map((row) => [row.ingredientId, row.quantity]));
  };

  const statuses = (responses: request.Response[]) =>
    responses.map((res) => res.status).sort((a, b) => a - b);

  beforeAll(async () => {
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
    app = nestApp;
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    // Serveur démarré une fois : sinon supertest l'ouvre pour la première requête
    // d'une rafale et le referme dès qu'elle se termine (`ECONNRESET` possible).
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
    prisma = app.get(PrismaService);

    tokens.user1 = await register(user1);
    tokens.user2 = await register(user2);
    userId1 = (
      await prisma.user.findUniqueOrThrow({
        where: { email: user1.email },
        select: { id: true },
      })
    ).id;
    userId2 = (
      await prisma.user.findUniqueOrThrow({
        where: { email: user2.email },
        select: { id: true },
      })
    ).id;

    flourId = await createIngredient(tokens.user1, 'Farine concurrence e2e');
    sugarId = await createIngredient(tokens.user1, 'Sucre concurrence e2e');
    await setStock(tokens.user1, flourId, 500);
    await setStock(tokens.user1, sugarId, 300);
    recipeId = await createRecipe(tokens.user1, 'Gâteau concurrence', [
      { ingredientId: flourId, quantity: 200, unit: 'G' },
      { ingredientId: sugarId, quantity: 100, unit: 'G' },
    ]);

    semolinaId = await createIngredient(
      tokens.user2,
      'Semoule concurrence e2e',
    );
    semolinaRecipeId = await createRecipe(
      tokens.user2,
      'Couscous concurrence',
      [{ ingredientId: semolinaId, quantity: 200, unit: 'G' }],
    );
  });

  afterAll(async () => {
    // Si `beforeAll` a échoué avant l'initialisation, on laisse paraître
    // l'erreur d'origine plutôt que d'en ajouter une au nettoyage.
    if (prisma) {
      // Les ingrédients sont protégés par ON DELETE RESTRICT : on vide les
      // tables qui les référencent avant de supprimer les utilisateurs.
      const ids = [userId1, userId2, userId3].filter((id): id is string =>
        Boolean(id),
      );
      if (ids.length > 0) {
        // Les entrées du calendrier emportent leur historique de consommation.
        await prisma.calendarEntry.deleteMany({
          where: { userId: { in: ids } },
        });
        await prisma.shoppingItem.deleteMany({
          where: { list: { userId: { in: ids } } },
        });
        await prisma.recipeIngredient.deleteMany({
          where: { recipe: { userId: { in: ids } } },
        });
        await prisma.stock.deleteMany({ where: { userId: { in: ids } } });
        await prisma.user.deleteMany({ where: { id: { in: ids } } });
      }
    }
    if (app) {
      await app.close();
    }
  });

  describe('repas du calendrier', () => {
    let entryId: string;

    beforeAll(async () => {
      entryId = await plan(tokens.user1, recipeId, 0);
    });

    it('plusieurs validations simultanées laissent le stock comme une seule validation', async () => {
      const responses = await inParallel(PARALLEL, () =>
        validateMeal(tokens.user1, entryId, true),
      );

      expect(statuses(responses)).toEqual(Array(PARALLEL).fill(200));
      expect(await stockOf(userId1)).toEqual(
        new Map([
          [flourId, 300],
          [sugarId, 200],
        ]),
      );
      expect(await consumptionsOf(entryId)).toEqual(
        new Map([
          [flourId, 200],
          [sugarId, 100],
        ]),
      );
      const entry = await prisma.calendarEntry.findUniqueOrThrow({
        where: { id: entryId },
      });
      expect(entry.done).toBe(true);
    });

    it('plusieurs validations simultanées d’un repas déjà validé ne changent rien', async () => {
      const responses = await inParallel(PARALLEL, () =>
        validateMeal(tokens.user1, entryId, true),
      );

      expect(statuses(responses)).toEqual(Array(PARALLEL).fill(200));
      expect(await stockOf(userId1)).toEqual(
        new Map([
          [flourId, 300],
          [sugarId, 200],
        ]),
      );
      expect(await consumptionsOf(entryId)).toEqual(
        new Map([
          [flourId, 200],
          [sugarId, 100],
        ]),
      );
    });

    it('plusieurs dévalidations simultanées restituent le stock une seule fois', async () => {
      const responses = await inParallel(PARALLEL, () =>
        validateMeal(tokens.user1, entryId, false),
      );

      expect(statuses(responses)).toEqual(Array(PARALLEL).fill(200));
      expect(await stockOf(userId1)).toEqual(
        new Map([
          [flourId, 500],
          [sugarId, 300],
        ]),
      );
      expect((await consumptionsOf(entryId)).size).toBe(0);
      const entry = await prisma.calendarEntry.findUniqueOrThrow({
        where: { id: entryId },
      });
      expect(entry.done).toBe(false);
      expect(entry.actualRecipeId).toBeNull();
    });

    it('des validations et des dévalidations mélangées laissent un état cohérent', async () => {
      const responses = await Promise.all(
        Array.from({ length: PARALLEL }, (_, index) =>
          validateMeal(tokens.user1, entryId, index % 2 === 0),
        ),
      );

      expect(statuses(responses)).toEqual(Array(PARALLEL).fill(200));
      const entry = await prisma.calendarEntry.findUniqueOrThrow({
        where: { id: entryId },
      });
      // Quel que soit l'ordre d'arrivée : validé = consommé une fois,
      // dévalidé = tout restitué, jamais un état intermédiaire.
      if (entry.done) {
        expect(await stockOf(userId1)).toEqual(
          new Map([
            [flourId, 300],
            [sugarId, 200],
          ]),
        );
        expect((await consumptionsOf(entryId)).size).toBe(2);
      } else {
        expect(await stockOf(userId1)).toEqual(
          new Map([
            [flourId, 500],
            [sugarId, 300],
          ]),
        );
        expect((await consumptionsOf(entryId)).size).toBe(0);
      }
    });

    it('une validation puis une dévalidation successives restent exactes après ces rafales', async () => {
      await validateMeal(tokens.user1, entryId, true).expect(200);
      expect((await stockOf(userId1)).get(flourId)).toBe(300);

      await validateMeal(tokens.user1, entryId, false).expect(200);
      expect(await stockOf(userId1)).toEqual(
        new Map([
          [flourId, 500],
          [sugarId, 300],
        ]),
      );
    });

    it('les demandes simultanées d’un autre utilisateur sont toutes refusées (403) sans toucher au stock', async () => {
      await validateMeal(tokens.user1, entryId, true).expect(200);

      const responses = await inParallel(PARALLEL, () =>
        validateMeal(tokens.user2, entryId, false),
      );

      expect(statuses(responses)).toEqual(Array(PARALLEL).fill(403));
      expect(await stockOf(userId1)).toEqual(
        new Map([
          [flourId, 300],
          [sugarId, 200],
        ]),
      );
      expect((await consumptionsOf(entryId)).size).toBe(2);
    });
  });

  describe('liste de courses', () => {
    let listId: string;

    beforeAll(async () => {
      await plan(tokens.user2, semolinaRecipeId, 10);
      const generated = await request(server)
        .post('/shopping/generate')
        .set(as(tokens.user2))
        .send({ periodStart: isoDate(10), periodEnd: isoDate(10) })
        .expect(201);
      const list = body<ShoppingListResponse[]>(generated)[0];
      listId = list.id;
      expect(list.items).toHaveLength(1);
      expect(list.items[0].quantityNeeded).toBe(200);

      await request(server)
        .patch(`/shopping/${listId}/items/${list.items[0].id}`)
        .set(as(tokens.user2))
        .send({ checked: true })
        .expect(200);
    });

    const validateList = () =>
      request(server)
        .post(`/shopping/${listId}/validate`)
        .set(as(tokens.user2));
    const unvalidateList = () =>
      request(server)
        .post(`/shopping/${listId}/unvalidate`)
        .set(as(tokens.user2));

    it('plusieurs validations simultanées : une seule aboutit, le stock est ajouté une fois', async () => {
      const responses = await inParallel(PARALLEL, validateList);

      expect(statuses(responses)).toEqual([
        201,
        ...Array<number>(PARALLEL - 1).fill(409),
      ]);
      for (const res of responses.filter((r) => r.status === 409)) {
        expect(body<ErrorResponse>(res).message).toBe(
          'Cette liste de courses est déjà validée',
        );
      }
      expect(await stockOf(userId2)).toEqual(new Map([[semolinaId, 200]]));
      const list = await prisma.shoppingList.findUniqueOrThrow({
        where: { id: listId },
        include: { items: true },
      });
      expect(list.validated).toBe(true);
      expect(list.items[0].purchasedQuantity).toBe(200);
    });

    it('plusieurs dévalidations simultanées : une seule aboutit, le stock est retiré une fois', async () => {
      // Du stock acquis par ailleurs : une double dévalidation l'entamerait.
      await prisma.stock.update({
        where: {
          userId_ingredientId: { userId: userId2, ingredientId: semolinaId },
        },
        data: { quantity: { increment: 500 } },
      });

      const responses = await inParallel(PARALLEL, unvalidateList);

      expect(statuses(responses)).toEqual([
        201,
        ...Array<number>(PARALLEL - 1).fill(409),
      ]);
      for (const res of responses.filter((r) => r.status === 409)) {
        expect(body<ErrorResponse>(res).message).toBe(
          "Cette liste de courses n'est pas validée",
        );
      }
      expect(await stockOf(userId2)).toEqual(new Map([[semolinaId, 500]]));
      const list = await prisma.shoppingList.findUniqueOrThrow({
        where: { id: listId },
        include: { items: true },
      });
      expect(list.validated).toBe(false);
      expect(list.items[0].purchasedQuantity).toBe(0);
    });

    it('des validations et des dévalidations mélangées laissent un état cohérent', async () => {
      const responses = await Promise.all(
        Array.from({ length: PARALLEL }, (_, index) =>
          index % 2 === 0 ? validateList() : unvalidateList(),
        ),
      );

      // Chaque réponse est un succès ou un conflit, jamais une erreur serveur.
      for (const res of responses) {
        expect([201, 409]).toContain(res.status);
      }
      const list = await prisma.shoppingList.findUniqueOrThrow({
        where: { id: listId },
        include: { items: true },
      });
      const stock = (await stockOf(userId2)).get(semolinaId);
      // Stock de départ : 500. Liste validée = 200 de plus, sinon rien.
      if (list.validated) {
        expect(stock).toBe(700);
        expect(list.items[0].purchasedQuantity).toBe(200);
      } else {
        expect(stock).toBe(500);
        expect(list.items[0].purchasedQuantity).toBe(0);
      }
    });
  });

  // Deux repas qui partagent deux ingrédients, listés dans l'ordre inverse
  // dans leurs recettes : chaque transaction parcourt le stock dans le même
  // ordre, donc aucune paire de demandes ne s'interbloque.
  describe('deux repas qui partagent des ingrédients', () => {
    const ROUNDS = 3;
    let entryOne: string;
    let entryTwo: string;
    let recipeOne: string;
    let recipeTwo: string;
    let xId: string;
    let yId: string;

    beforeAll(async () => {
      tokens.user3 = await register(user3);
      userId3 = (
        await prisma.user.findUniqueOrThrow({
          where: { email: user3.email },
          select: { id: true },
        })
      ).id;

      xId = await createIngredient(
        tokens.user3,
        'Ingrédient X concurrence e2e',
      );
      yId = await createIngredient(
        tokens.user3,
        'Ingrédient Y concurrence e2e',
      );
      // Stock très large : aucune ligne n'est jamais épuisée.
      await setStock(tokens.user3, xId, 100000);
      await setStock(tokens.user3, yId, 100000);
      recipeOne = await createRecipe(tokens.user3, 'Recette un concurrence', [
        { ingredientId: xId, quantity: 200, unit: 'G' },
        { ingredientId: yId, quantity: 100, unit: 'G' },
      ]);
      recipeTwo = await createRecipe(tokens.user3, 'Recette deux concurrence', [
        { ingredientId: yId, quantity: 50, unit: 'G' },
        { ingredientId: xId, quantity: 100, unit: 'G' },
      ]);
      entryOne = await plan(tokens.user3, recipeOne, 20);
      entryTwo = await plan(tokens.user3, recipeTwo, 21);
    });

    const validateWith = (
      entryId: string,
      done: boolean,
      actualRecipeId?: string,
    ) =>
      request(server)
        .patch(`/calendar/${entryId}/validate`)
        .set(as(tokens.user3))
        .send(actualRecipeId ? { done, actualRecipeId } : { done });

    // Trois demandes pour un repas, deux pour l'autre, les cinq en même temps :
    // la file d'écritures de stock d'un utilisateur en accepte cinq (#142).
    const wave = (
      done: boolean,
      recipes: { one?: string; two?: string } = {},
    ) =>
      Promise.all([
        ...Array.from({ length: 3 }, () =>
          validateWith(entryOne, done, recipes.one),
        ),
        ...Array.from({ length: 2 }, () =>
          validateWith(entryTwo, done, recipes.two),
        ),
      ]);

    it('les validations, re-validations avec l’autre recette et dévalidations simultanées aboutissent toutes', async () => {
      for (let round = 0; round < ROUNDS; round++) {
        const first = await wave(true, { one: recipeOne, two: recipeTwo });
        expect(statuses(first)).toEqual(Array<number>(5).fill(200));
        expect(await consumptionsOf(entryOne)).toEqual(
          new Map([
            [xId, 200],
            [yId, 100],
          ]),
        );
        expect(await consumptionsOf(entryTwo)).toEqual(
          new Map([
            [yId, 50],
            [xId, 100],
          ]),
        );

        // Chaque repas est re-validé avec la recette de l'autre.
        const swapped = await wave(true, { one: recipeTwo, two: recipeOne });
        expect(statuses(swapped)).toEqual(Array<number>(5).fill(200));
        expect(await consumptionsOf(entryOne)).toEqual(
          new Map([
            [yId, 50],
            [xId, 100],
          ]),
        );
        expect(await consumptionsOf(entryTwo)).toEqual(
          new Map([
            [xId, 200],
            [yId, 100],
          ]),
        );

        const undone = await wave(false);
        expect(statuses(undone)).toEqual(Array<number>(5).fill(200));
        expect((await consumptionsOf(entryOne)).size).toBe(0);
        expect((await consumptionsOf(entryTwo)).size).toBe(0);
      }
    });
  });
});
