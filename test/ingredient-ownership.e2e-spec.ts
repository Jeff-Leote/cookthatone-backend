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

const ACCESS_DENIED = "Tu n'as pas accès à cette ressource";
const NOT_FOUND = 'Ingrédient introuvable';
const UNKNOWN_ID = '00000000-0000-4000-8000-000000000000';

// Appartenance des ingrédients : un identifiant inconnu répond 404, celui d'un
// autre utilisateur 403 (même réponse que les recettes, le stock, les courses et
// le calendrier), sans nom ni détail et sans aucun effet.
describe('Ingrédients : appartenance (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let server: App;

  const uniqueSuffix = Date.now().toString().slice(-8);
  const makeUser = (label: string) => ({
    email: `e2e-own-${label}-${uniqueSuffix}@test.local`,
    pseudo: `e2eown${label}${uniqueSuffix}`,
    password: 'motdepasse123',
  });
  const user1 = makeUser('a');
  const user2 = makeUser('b');
  const tokens: Record<string, string> = {};

  // Le limiteur global tolère 30 requêtes par minute et par IP : chaque requête
  // porte une IP source distincte pour que cette suite ne le déclenche pas.
  const nextIp = ipSource('ingredient-ownership');
  const as = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'X-Forwarded-For': nextIp(),
  });

  let userId1: string;
  let userId2: string;
  // Ingrédient du premier utilisateur, avec du stock et une recette.
  let foreignId: string;
  // Recette du second utilisateur, qui tente d'y ajouter l'ingrédient du premier.
  let ownRecipeId: string;

  async function register(user: ReturnType<typeof makeUser>) {
    await request(server).post('/auth/register').send(user).expect(201);
    await prisma.user.update({
      where: { email: user.email },
      data: { emailVerified: true },
    });
    const login = await request(server).post('/auth/login').send(user);
    return body<AuthResponse>(login).access_token;
  }

  const expectDenied = (res: request.Response) => {
    expect(res.status).toBe(403);
    expect(body<ErrorResponse>(res).message).toBe(ACCESS_DENIED);
    expect(JSON.stringify(res.body)).not.toContain('Farine');
  };
  const expectUnknown = (res: request.Response) => {
    expect(res.status).toBe(404);
    expect(body<ErrorResponse>(res).message).toBe(NOT_FOUND);
  };

  // État du premier utilisateur, pour vérifier qu'un refus n'a rien écrit.
  const foreignState = async () => ({
    ingredient: await prisma.ingredient.findUniqueOrThrow({
      where: { id: foreignId },
    }),
    stock: await prisma.stock.findMany({ where: { userId: userId1 } }),
  });
  const secondUserCounts = async () => ({
    stock: await prisma.stock.count({ where: { userId: userId2 } }),
    recipes: await prisma.recipe.count({ where: { userId: userId2 } }),
    lines: await prisma.recipeIngredient.count({
      where: { recipe: { userId: userId2 } },
    }),
    ingredients: await prisma.ingredient.count({ where: { userId: userId2 } }),
  });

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
    userId1 = (
      await prisma.user.findUniqueOrThrow({ where: { email: user1.email } })
    ).id;
    userId2 = (
      await prisma.user.findUniqueOrThrow({ where: { email: user2.email } })
    ).id;

    const ingredient = await request(server)
      .post('/ingredients')
      .set(as(tokens.user1))
      .send({ name: 'Farine propriété e2e', defaultUnit: 'G' })
      .expect(201);
    foreignId = body<EntityId>(ingredient).id;
    await request(server)
      .post('/stock')
      .set(as(tokens.user1))
      .send({ ingredientId: foreignId, quantity: 500, unit: 'G' })
      .expect(201);
    await request(server)
      .post('/recipes')
      .set(as(tokens.user1))
      .send({
        title: 'Gâteau propriété e2e',
        servings: 2,
        ingredients: [{ ingredientId: foreignId, quantity: 200, unit: 'G' }],
      })
      .expect(201);

    const recipe = await request(server)
      .post('/recipes')
      .set(as(tokens.user2))
      .send({ title: 'Tarte propriété e2e', servings: 2 })
      .expect(201);
    ownRecipeId = body<EntityId>(recipe).id;
  });

  afterAll(async () => {
    // Si `beforeAll` a échoué avant l'initialisation, on laisse paraître
    // l'erreur d'origine plutôt que d'en ajouter une au nettoyage.
    if (prisma) {
      const users = await prisma.user.findMany({
        where: { email: { in: [user1.email, user2.email] } },
        select: { id: true },
      });
      const ids = users.map((user) => user.id);
      if (ids.length > 0) {
        // Les ingrédients sont protégés par ON DELETE RESTRICT : on vide les
        // tables qui les référencent avant de supprimer les utilisateurs.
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

  describe('PATCH /ingredients/:id', () => {
    it.each([
      ['un renommage', { name: 'Farine pirate' }],
      ['un changement d’unité', { defaultUnit: 'KG' }],
    ])(
      'refuse %s sur l’ingrédient d’un autre utilisateur (403), sans aucun effet',
      async (_label, payload) => {
        const before = await foreignState();

        const res = await request(server)
          .patch(`/ingredients/${foreignId}`)
          .set(as(tokens.user2))
          .send(payload);

        expectDenied(res);
        expect(await foreignState()).toEqual(before);
      },
    );

    it('renvoie 404 pour un identifiant inconnu', async () => {
      const res = await request(server)
        .patch(`/ingredients/${UNKNOWN_ID}`)
        .set(as(tokens.user2))
        .send({ name: 'Inconnu' });

      expectUnknown(res);
    });

    it('le propriétaire peut toujours renommer son ingrédient', async () => {
      const res = await request(server)
        .patch(`/ingredients/${foreignId}`)
        .set(as(tokens.user1))
        .send({ name: 'Farine renommée e2e' })
        .expect(200);

      expect(body<{ id: string; name: string }>(res)).toMatchObject({
        id: foreignId,
        name: 'Farine renommée e2e',
      });
      const stored = await prisma.ingredient.findUniqueOrThrow({
        where: { id: foreignId },
      });
      expect(stored.name).toBe('Farine renommée e2e');
    });
  });

  describe('DELETE /ingredients/:id', () => {
    it('refuse de supprimer l’ingrédient d’un autre utilisateur (403), qui reste en place', async () => {
      const before = await foreignState();

      const res = await request(server)
        .delete(`/ingredients/${foreignId}`)
        .set(as(tokens.user2));

      expectDenied(res);
      expect(await foreignState()).toEqual(before);
    });

    it('renvoie 404 pour un identifiant inconnu', async () => {
      const res = await request(server)
        .delete(`/ingredients/${UNKNOWN_ID}`)
        .set(as(tokens.user2));

      expectUnknown(res);
    });
  });

  describe('POST /stock', () => {
    it('refuse l’ingrédient d’un autre utilisateur (403) sans créer de stock', async () => {
      const before = await secondUserCounts();
      const stockBefore = await foreignState();

      const res = await request(server)
        .post('/stock')
        .set(as(tokens.user2))
        .send({ ingredientId: foreignId, quantity: 1, unit: 'KG' });

      expectDenied(res);
      expect(await secondUserCounts()).toEqual(before);
      expect(await foreignState()).toEqual(stockBefore);
    });

    it('renvoie 404 pour un identifiant inconnu', async () => {
      const before = await secondUserCounts();

      const res = await request(server)
        .post('/stock')
        .set(as(tokens.user2))
        .send({ ingredientId: UNKNOWN_ID, quantity: 1, unit: 'KG' });

      expectUnknown(res);
      expect(await secondUserCounts()).toEqual(before);
    });
  });

  describe('lignes de recette', () => {
    const line = (ingredientId: string) => ({
      ingredientId,
      quantity: 1,
      unit: 'G',
    });

    it('POST /recipes refuse l’ingrédient d’un autre utilisateur (403) sans créer de recette', async () => {
      const before = await secondUserCounts();

      const res = await request(server)
        .post('/recipes')
        .set(as(tokens.user2))
        .send({
          title: 'Intrusion e2e',
          servings: 2,
          ingredients: [line(foreignId)],
        });

      expectDenied(res);
      expect(await secondUserCounts()).toEqual(before);
    });

    it('POST /recipes renvoie 404 pour un identifiant inconnu', async () => {
      const before = await secondUserCounts();

      const res = await request(server)
        .post('/recipes')
        .set(as(tokens.user2))
        .send({
          title: 'Inconnu e2e',
          servings: 2,
          ingredients: [line(UNKNOWN_ID)],
        });

      expectUnknown(res);
      expect(await secondUserCounts()).toEqual(before);
    });

    it('POST /recipes évalue les identifiants dans l’ordre reçu : le premier fautif décide', async () => {
      const before = await secondUserCounts();

      const unknownFirst = await request(server)
        .post('/recipes')
        .set(as(tokens.user2))
        .send({
          title: 'Ordre a e2e',
          servings: 2,
          ingredients: [line(UNKNOWN_ID), line(foreignId)],
        });
      const foreignFirst = await request(server)
        .post('/recipes')
        .set(as(tokens.user2))
        .send({
          title: 'Ordre b e2e',
          servings: 2,
          ingredients: [line(foreignId), line(UNKNOWN_ID)],
        });

      expectUnknown(unknownFirst);
      expectDenied(foreignFirst);
      expect(await secondUserCounts()).toEqual(before);
    });

    it('POST /recipes/:id/ingredients refuse l’ingrédient d’un autre utilisateur (403) sans ajouter de ligne', async () => {
      const before = await secondUserCounts();

      const res = await request(server)
        .post(`/recipes/${ownRecipeId}/ingredients`)
        .set(as(tokens.user2))
        .send(line(foreignId));

      expectDenied(res);
      expect(await secondUserCounts()).toEqual(before);
    });

    it('POST /recipes/:id/ingredients renvoie 404 pour un identifiant inconnu', async () => {
      const before = await secondUserCounts();

      const res = await request(server)
        .post(`/recipes/${ownRecipeId}/ingredients`)
        .set(as(tokens.user2))
        .send(line(UNKNOWN_ID));

      expectUnknown(res);
      expect(await secondUserCounts()).toEqual(before);
    });
  });

  describe('POST /recipes/import/confirm', () => {
    const confirm = (ingredientId: string) =>
      request(server)
        .post('/recipes/import/confirm')
        .set(as(tokens.user2))
        .send({
          title: 'Import e2e',
          servings: 2,
          ingredients: [
            { name: 'Ingrédient neuf e2e', quantity: 1, unit: 'G' },
            { ingredientId, quantity: 1, unit: 'G' },
          ],
        });

    it('refuse l’ingrédient d’un autre utilisateur (403) sans rien créer', async () => {
      const before = await secondUserCounts();

      expectDenied(await confirm(foreignId));

      expect(await secondUserCounts()).toEqual(before);
    });

    it('renvoie 404 pour un identifiant inconnu, sans rien créer', async () => {
      const before = await secondUserCounts();

      expectUnknown(await confirm(UNKNOWN_ID));

      expect(await secondUserCounts()).toEqual(before);
    });
  });
});
