import { Test, TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureBodyParsers } from '../src/common/body-parsers';
import { MAX_INGREDIENTS, MAX_STEPS } from '../src/common/limits';
import { PrismaService } from '../src/prisma/services/prisma.service';
import { RedisService } from '../src/redis/services/redis.service';
import { EmailService } from '../src/email/services/email.service';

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
interface RecipeResponse {
  id: string;
  recipeIngredients: unknown[];
  steps: Array<{ stepOrder: number; instruction: string }>;
}

const MESSAGES = {
  ingredients: 'La recette ne peut pas avoir plus de 100 ingrédients',
  steps: 'La recette ne peut pas avoir plus de 100 étapes',
};

const steps = (count: number) =>
  Array.from({ length: count }, (_, i) => ({
    stepOrder: i + 1,
    instruction: `Étape ${i + 1}`,
  }));

// Ticket #154 : plafond du nombre de lignes d'une recette (ingrédients et
// étapes), à la création et au remplacement des étapes.
describe('Plafond des lignes d’une recette (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let server: App;
  let token: string;
  let userId: string;
  // Une ligne par ingrédient (contrainte unique) : MAX_INGREDIENTS + 1 ingrédients.
  let ingredientIds: string[];

  const uniqueSuffix = Date.now().toString().slice(-8);
  const user = {
    email: `e2e-plafond-${uniqueSuffix}@test.local`,
    pseudo: `e2eplaf${uniqueSuffix}`,
    password: 'motdepasse123',
  };

  // Limiteurs de débit : une IP source distincte par requête (`trust proxy`).
  let requestCount = 0;
  const nextIp = () => `10.15.${requestCount >> 8}.${requestCount++ & 255}`;
  const auth = () => ({
    Authorization: `Bearer ${token}`,
    'X-Forwarded-For': nextIp(),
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
    nestApp.set('trust proxy', 1);
    configureBodyParsers(nestApp);
    app = nestApp;
    // Même pipe global qu'en production (main.ts).
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    server = app.getHttpServer();
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);

    await request(server)
      .post('/auth/register')
      .set('X-Forwarded-For', nextIp())
      .send(user)
      .expect(201);
    const row = await prisma.user.update({
      where: { email: user.email },
      data: { emailVerified: true },
    });
    userId = row.id;
    const login = await request(server)
      .post('/auth/login')
      .set('X-Forwarded-For', nextIp())
      .send(user);
    token = body<AuthResponse>(login).access_token;

    await prisma.ingredient.createMany({
      data: Array.from({ length: MAX_INGREDIENTS + 1 }, (_, i) => ({
        userId,
        name: `Ingrédient ${i + 1}`,
        defaultUnit: 'G' as const,
      })),
    });
    const rows = await prisma.ingredient.findMany({ where: { userId } });
    ingredientIds = rows.map((r) => r.id);
  });

  afterAll(async () => {
    await redis.deleteByPrefix(`recipes:${userId}:`);
    // Recettes et ingrédients partent en cascade avec l'utilisateur de test.
    await prisma.user.deleteMany({ where: { email: user.email } });
    await app.close();
  });

  const post = (path: string, payload: object) =>
    request(server).post(path).set(auth()).send(payload);
  const put = (path: string, payload: object) =>
    request(server).put(path).set(auth()).send(payload);
  const patch = (path: string, payload: object) =>
    request(server).patch(path).set(auth()).send(payload);

  // Une ligne par ingrédient (contrainte unique) : jusqu'à 101 ingrédients.
  const lines = (count: number) =>
    ingredientIds
      .slice(0, count)
      .map((ingredientId) => ({ ingredientId, quantity: 1, unit: 'G' }));
  const countRecipes = () => prisma.recipe.count({ where: { userId } });

  const expectMessage = (res: request.Response, message: string) => {
    expect(body<ErrorResponse>(res).message).toEqual([message]);
  };

  describe('création (POST /recipes)', () => {
    it('accepte 100 ingrédients et refuse 101 (400, message français, rien d’écrit)', async () => {
      const ok = await post('/recipes', {
        title: 'Grande recette',
        ingredients: lines(MAX_INGREDIENTS),
      }).expect(201);
      expect(body<RecipeResponse>(ok).recipeIngredients).toHaveLength(
        MAX_INGREDIENTS,
      );

      const before = await countRecipes();
      const res = await post('/recipes', {
        title: 'Trop grande recette',
        ingredients: lines(MAX_INGREDIENTS + 1),
      }).expect(400);
      expectMessage(res, MESSAGES.ingredients);
      expect(await countRecipes()).toBe(before);
    });

    it('accepte 100 étapes et refuse 101 (400, message français, rien d’écrit)', async () => {
      const ok = await post('/recipes', {
        title: 'Longue recette',
        steps: steps(MAX_STEPS),
      }).expect(201);
      expect(body<RecipeResponse>(ok).steps).toHaveLength(MAX_STEPS);

      const before = await countRecipes();
      const res = await post('/recipes', {
        title: 'Trop longue recette',
        steps: steps(MAX_STEPS + 1),
      }).expect(400);
      expectMessage(res, MESSAGES.steps);
      expect(await countRecipes()).toBe(before);
    });
  });

  describe('remplacement des étapes (PUT /recipes/:id/steps)', () => {
    const createRecipe = async () =>
      body<RecipeResponse>(
        await post('/recipes', {
          title: 'Cake',
          steps: [{ stepOrder: 1, instruction: 'Mélanger' }],
        }).expect(201),
      );

    it('accepte 100 étapes puis refuse 101, les étapes restent celles du dernier remplacement', async () => {
      const recipe = await createRecipe();
      await put(`/recipes/${recipe.id}/steps`, {
        steps: steps(MAX_STEPS),
      }).expect(200);

      const res = await put(`/recipes/${recipe.id}/steps`, {
        steps: steps(MAX_STEPS + 1),
      }).expect(400);
      expectMessage(res, MESSAGES.steps);
      expect(
        await prisma.recipeStep.count({ where: { recipeId: recipe.id } }),
      ).toBe(MAX_STEPS);
    });

    it('refuse 101 étapes sans toucher aux étapes d’origine', async () => {
      const recipe = await createRecipe();
      await put(`/recipes/${recipe.id}/steps`, {
        steps: steps(MAX_STEPS + 1),
      }).expect(400);
      const stored = await prisma.recipeStep.findMany({
        where: { recipeId: recipe.id },
      });
      expect(stored).toHaveLength(1);
      expect(stored[0].instruction).toBe('Mélanger');
    });
  });

  describe('recette déjà au-dessus de la borne (données antérieures)', () => {
    it('reste modifiable : la borne ne vise que le contenu envoyé', async () => {
      const recipe = await prisma.recipe.create({
        data: { userId, title: 'Ancienne recette' },
      });
      await prisma.recipeIngredient.createMany({
        data: ingredientIds
          .slice(0, MAX_INGREDIENTS + 1)
          .map((ingredientId) => ({
            recipeId: recipe.id,
            ingredientId,
            quantity: 1,
            unit: 'G' as const,
          })),
      });
      await prisma.recipeStep.createMany({
        data: steps(MAX_STEPS + 1).map((step) => ({
          recipeId: recipe.id,
          ...step,
        })),
      });

      await patch(`/recipes/${recipe.id}`, { title: 'Titre modifié' }).expect(
        200,
      );
      await request(server)
        .get(`/recipes/${recipe.id}`)
        .set(auth())
        .expect(200);
      // Le remplacement par 100 étapes ramène la recette sous la borne.
      await put(`/recipes/${recipe.id}/steps`, {
        steps: steps(MAX_STEPS),
      }).expect(200);
      expect(
        await prisma.recipeStep.count({ where: { recipeId: recipe.id } }),
      ).toBe(MAX_STEPS);
    });
  });
});
