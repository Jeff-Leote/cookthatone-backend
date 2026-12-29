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
interface CalendarEntryResponse {
  id: string;
  recipeId: string;
  actualRecipeId: string | null;
  done: boolean;
  recipe: Record<string, unknown>;
  actualRecipe: Record<string, unknown> | null;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const ACCESS_DENIED = "Tu n'as pas accès à cette ressource";

// Appartenance des recettes dans le calendrier (#125) : même réponse que les
// routes de recettes, aucune écriture et aucun mouvement de stock en cas de refus.
describe('Calendrier : appartenance des recettes (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let server: App;

  const uniqueSuffix = Date.now().toString().slice(-8);
  const makeUser = (label: string) => ({
    email: `e2e-cal-${label}-${uniqueSuffix}@test.local`,
    pseudo: `e2ecal${label}${uniqueSuffix}`,
    password: 'motdepasse123',
  });
  const user1 = makeUser('a');
  const user2 = makeUser('b');
  const tokens: Record<string, string> = {};

  // Le limiteur global tolère 30 requêtes par minute et par IP : chaque requête
  // porte une IP source distincte pour que cette suite ne le déclenche pas.
  const nextIp = ipSource('calendar-ownership');
  const as = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'X-Forwarded-For': nextIp(),
  });

  const base = new Date(Date.now() + 30 * MS_PER_DAY);
  const isoDate = (offsetDays: number) =>
    new Date(base.getTime() + offsetDays * MS_PER_DAY)
      .toISOString()
      .slice(0, 10);

  let flourId: string;
  let ownRecipeId: string;
  let otherOwnRecipeId: string;
  let foreignRecipeId: string;
  let userId1: string;

  async function register(user: ReturnType<typeof makeUser>) {
    await request(server).post('/auth/register').send(user).expect(201);
    await prisma.user.update({
      where: { email: user.email },
      data: { emailVerified: true },
    });
    const login = await request(server).post('/auth/login').send(user);
    return body<AuthResponse>(login).access_token;
  }

  const createRecipe = async (
    token: string,
    title: string,
    ingredients: unknown[] = [],
  ) => {
    const res = await request(server)
      .post('/recipes')
      .set(as(token))
      .send({ title, servings: 2, ingredients })
      .expect(201);
    return body<EntityId>(res).id;
  };

  const plan = (token: string, recipeId: string, day: number) =>
    request(server)
      .post('/calendar')
      .set(as(token))
      .send({
        recipeId,
        plannedDate: isoDate(day),
        mealSlot: 'MIDI',
        servings: 2,
      });

  const stockOf = (userId: string) =>
    prisma.stock.findMany({ where: { userId }, select: { quantity: true } });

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
    await app.init();
    server = app.getHttpServer();
    prisma = app.get(PrismaService);

    tokens.user1 = await register(user1);
    tokens.user2 = await register(user2);

    const flour = await request(server)
      .post('/ingredients')
      .set(as(tokens.user1))
      .send({ name: 'Farine calendrier e2e', defaultUnit: 'G' })
      .expect(201);
    flourId = body<EntityId>(flour).id;

    await request(server)
      .post('/stock')
      .set(as(tokens.user1))
      .send({ ingredientId: flourId, quantity: 500, unit: 'G' })
      .expect(201);

    const line = { ingredientId: flourId, quantity: 200, unit: 'G' };
    ownRecipeId = await createRecipe(tokens.user1, 'Gâteau a', [line]);
    otherOwnRecipeId = await createRecipe(tokens.user1, 'Gâteau b', [line]);
    foreignRecipeId = await createRecipe(tokens.user2, 'Tarte de l’autre');

    const me = await prisma.user.findUniqueOrThrow({
      where: { email: user1.email },
      select: { id: true },
    });
    userId1 = me.id;
  });

  afterAll(async () => {
    // Si `beforeAll` a échoué avant l'initialisation, on laisse paraître
    // l'erreur d'origine plutôt que d'en ajouter une au nettoyage.
    if (prisma) {
      // Les ingrédients sont protégés par ON DELETE RESTRICT : on vide les
      // tables qui les référencent avant de supprimer les utilisateurs.
      const users = await prisma.user.findMany({
        where: { email: { in: [user1.email, user2.email] } },
        select: { id: true },
      });
      const ids = users.map((user) => user.id);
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

  describe('planification', () => {
    it("refuse la recette d'un autre utilisateur (403, même message que les recettes) sans créer d'entrée", async () => {
      const res = await plan(tokens.user1, foreignRecipeId, 1).expect(403);
      expect(body<ErrorResponse>(res).message).toBe(ACCESS_DENIED);

      const recipeRes = await request(server)
        .get(`/recipes/${foreignRecipeId}`)
        .set(as(tokens.user1))
        .expect(403);
      expect(body<ErrorResponse>(recipeRes).message).toBe(ACCESS_DENIED);

      expect(
        await prisma.calendarEntry.count({ where: { userId: userId1 } }),
      ).toBe(0);
    });

    it('refuse une recette inexistante (404, même message que les recettes)', async () => {
      const res = await plan(
        tokens.user1,
        '11111111-1111-4111-8111-111111111111',
        1,
      ).expect(404);
      expect(body<ErrorResponse>(res).message).toBe('Recette introuvable');
      expect(
        await prisma.calendarEntry.count({ where: { userId: userId1 } }),
      ).toBe(0);
    });

    it('planifie une recette de l’utilisateur et ne renvoie que son identifiant et son titre', async () => {
      const res = await plan(tokens.user1, ownRecipeId, 1).expect(201);
      const entry = body<CalendarEntryResponse>(res);

      expect(entry.recipeId).toBe(ownRecipeId);
      expect(entry.recipe).toEqual({ id: ownRecipeId, title: 'Gâteau a' });
      expect(entry.actualRecipe).toBeNull();
    });

    it('la lecture du calendrier renvoie la même forme réduite', async () => {
      const res = await request(server)
        .get('/calendar')
        .query({ from: isoDate(0), to: isoDate(3) })
        .set(as(tokens.user1))
        .expect(200);
      const [entry] = body<CalendarEntryResponse[]>(res);

      expect(entry.recipe).toEqual({ id: ownRecipeId, title: 'Gâteau a' });
    });
  });

  describe('validation d’un repas', () => {
    let entryId: string;

    beforeAll(async () => {
      const entry = await prisma.calendarEntry.findFirstOrThrow({
        where: { userId: userId1 },
      });
      entryId = entry.id;
    });

    it("refuse la recette d'un autre utilisateur (403) : repas non validé, stock inchangé", async () => {
      const res = await request(server)
        .patch(`/calendar/${entryId}/validate`)
        .set(as(tokens.user1))
        .send({ done: true, actualRecipeId: foreignRecipeId })
        .expect(403);
      expect(body<ErrorResponse>(res).message).toBe(ACCESS_DENIED);

      const entry = await prisma.calendarEntry.findUniqueOrThrow({
        where: { id: entryId },
      });
      expect(entry.done).toBe(false);
      expect(entry.actualRecipeId).toBeNull();
      expect(await stockOf(userId1)).toEqual([{ quantity: 500 }]);
      expect(
        await prisma.calendarEntryConsumption.count({
          where: { calendarEntryId: entryId },
        }),
      ).toBe(0);
    });

    it('valide avec une autre recette de l’utilisateur et consomme le stock', async () => {
      const res = await request(server)
        .patch(`/calendar/${entryId}/validate`)
        .set(as(tokens.user1))
        .send({ done: true, actualRecipeId: otherOwnRecipeId })
        .expect(200);
      const entry = body<CalendarEntryResponse>(res);

      expect(entry.done).toBe(true);
      expect(entry.actualRecipeId).toBe(otherOwnRecipeId);
      expect(entry.actualRecipe).toEqual({
        id: otherOwnRecipeId,
        title: 'Gâteau b',
      });
      expect(await stockOf(userId1)).toEqual([{ quantity: 300 }]);
    });

    it('un repas déjà validé reste intact quand une nouvelle validation est refusée', async () => {
      await request(server)
        .patch(`/calendar/${entryId}/validate`)
        .set(as(tokens.user1))
        .send({ done: true, actualRecipeId: foreignRecipeId })
        .expect(403);

      const entry = await prisma.calendarEntry.findUniqueOrThrow({
        where: { id: entryId },
      });
      expect(entry.done).toBe(true);
      expect(entry.actualRecipeId).toBe(otherOwnRecipeId);
      expect(await stockOf(userId1)).toEqual([{ quantity: 300 }]);
    });

    it('dévalide le repas et remet le stock', async () => {
      await request(server)
        .patch(`/calendar/${entryId}/validate`)
        .set(as(tokens.user1))
        .send({ done: false })
        .expect(200);

      expect(await stockOf(userId1)).toEqual([{ quantity: 500 }]);
    });

    it('valide sans recette de remplacement avec la recette planifiée', async () => {
      const res = await request(server)
        .patch(`/calendar/${entryId}/validate`)
        .set(as(tokens.user1))
        .send({ done: true })
        .expect(200);

      expect(body<CalendarEntryResponse>(res).actualRecipeId).toBe(ownRecipeId);
      expect(await stockOf(userId1)).toEqual([{ quantity: 300 }]);
    });
  });

  describe('entrée d’un autre utilisateur', () => {
    it("l'autre utilisateur ne peut ni valider ni déplacer l'entrée (403)", async () => {
      const entry = await prisma.calendarEntry.findFirstOrThrow({
        where: { userId: userId1 },
      });

      await request(server)
        .patch(`/calendar/${entry.id}/validate`)
        .set(as(tokens.user2))
        .send({ done: true, actualRecipeId: foreignRecipeId })
        .expect(403);
      await request(server)
        .patch(`/calendar/${entry.id}/move`)
        .set(as(tokens.user2))
        .send({ plannedDate: isoDate(5), mealSlot: 'SOIR' })
        .expect(403);

      expect(await stockOf(userId1)).toEqual([{ quantity: 300 }]);
    });
  });

  describe('génération de la liste de courses', () => {
    const generate = (day: number) =>
      request(server)
        .post('/shopping/generate')
        .set(as(tokens.user1))
        .send({ periodStart: isoDate(day), periodEnd: isoDate(day) });

    it("ne lit pas une entrée dont la recette n'est pas à l'utilisateur", async () => {
      // Entrée écrite directement en base : l'API ne permet plus de la créer.
      await prisma.calendarEntry.create({
        data: {
          userId: userId1,
          recipeId: foreignRecipeId,
          plannedDate: new Date(isoDate(10)),
          mealSlot: 'MIDI',
          servings: 2,
        },
      });

      const res = await generate(10).expect(400);
      expect(body<ErrorResponse>(res).message).not.toContain('Tarte');
      expect(
        await prisma.shoppingList.count({ where: { userId: userId1 } }),
      ).toBe(0);
    });

    it("génère la liste d'une recette de l'utilisateur", async () => {
      await plan(tokens.user1, ownRecipeId, 11).expect(201);

      const res = await generate(11).expect(201);
      expect(body<unknown[]>(res)).toHaveLength(1);
    });
  });
});
