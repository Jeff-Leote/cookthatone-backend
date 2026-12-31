import { Test, TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureBodyParsers } from '../src/common/body-parsers';
import { MAX_INGREDIENTS } from '../src/common/limits';
import { PrismaService } from '../src/prisma/services/prisma.service';
import { RedisService } from '../src/redis/services/redis.service';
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

const MESSAGE = 'La recette ne peut pas avoir plus de 100 ingrédients';

// Ticket #164 : plafond du nombre de lignes à l'ajout d'un ingrédient à une
// recette existante (POST /recipes/:id/ingredients).
describe('Plafond à l’ajout d’un ingrédient (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let server: App;
  let token: string;
  let otherToken: string;
  let userId: string;
  // MAX_INGREDIENTS + 2 ingrédients : une ligne par ingrédient (contrainte unique).
  let ingredientIds: string[];
  let foreignIngredientId: string;

  const uniqueSuffix = Date.now().toString().slice(-8);
  const user = {
    email: `e2e-ajout-${uniqueSuffix}@test.local`,
    pseudo: `e2eaj${uniqueSuffix}`,
    password: 'motdepasse123',
  };
  const other = {
    email: `e2e-ajout-b-${uniqueSuffix}@test.local`,
    pseudo: `e2ajb${uniqueSuffix}`,
    password: 'motdepasse123',
  };

  // Limiteurs de débit : une IP source distincte par requête (`trust proxy`).
  const nextIp = ipSource('plafond-ajout-ingredient');
  const authWith = (jwt: string) => ({
    Authorization: `Bearer ${jwt}`,
    'X-Forwarded-For': nextIp(),
  });

  async function registerAndLogin(account: typeof user) {
    await request(server)
      .post('/auth/register')
      .set('X-Forwarded-For', nextIp())
      .send(account)
      .expect(201);
    const row = await prisma.user.update({
      where: { email: account.email },
      data: { emailVerified: true },
    });
    const login = await request(server)
      .post('/auth/login')
      .set('X-Forwarded-For', nextIp())
      .send(account);
    return { id: row.id, token: body<AuthResponse>(login).access_token };
  }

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

    const first = await registerAndLogin(user);
    userId = first.id;
    token = first.token;
    const second = await registerAndLogin(other);
    otherToken = second.token;

    await prisma.ingredient.createMany({
      data: Array.from({ length: MAX_INGREDIENTS + 2 }, (_, i) => ({
        userId,
        name: `Ingrédient ${i + 1}`,
        defaultUnit: 'G' as const,
      })),
    });
    const rows = await prisma.ingredient.findMany({
      where: { userId },
      orderBy: { name: 'asc' },
    });
    ingredientIds = rows.map((r) => r.id);
    const foreign = await prisma.ingredient.create({
      data: {
        userId: second.id,
        name: 'Ingrédient étranger',
        defaultUnit: 'G',
      },
    });
    foreignIngredientId = foreign.id;
  });

  afterAll(async () => {
    await redis.deleteByPrefix(`recipes:${userId}:`);
    // Recettes et ingrédients partent en cascade avec les utilisateurs de test.
    await prisma.user.deleteMany({
      where: { email: { in: [user.email, other.email] } },
    });
    await app.close();
  });

  // Recette de l'utilisateur avec `count` lignes, insérées directement en base
  // (le limiteur HTTP interdit 100 requêtes).
  const recipeWithLines = async (count: number) => {
    const recipe = await prisma.recipe.create({
      data: { userId, title: 'Recette de test' },
    });
    await prisma.recipeIngredient.createMany({
      data: ingredientIds.slice(0, count).map((ingredientId) => ({
        recipeId: recipe.id,
        ingredientId,
        quantity: 1,
        unit: 'G' as const,
      })),
    });
    return recipe.id;
  };
  const countLines = (recipeId: string) =>
    prisma.recipeIngredient.count({ where: { recipeId } });
  const add = (recipeId: string, ingredientId: string, jwt = token) =>
    request(server)
      .post(`/recipes/${recipeId}/ingredients`)
      .set(authWith(jwt))
      .send({ ingredientId, quantity: 1, unit: 'G' });

  it('accepte jusqu’à 100 lignes puis refuse la 101e (400, message exact, recette inchangée)', async () => {
    const recipeId = await recipeWithLines(MAX_INGREDIENTS - 2);

    await add(recipeId, ingredientIds[MAX_INGREDIENTS - 2]).expect(201);
    await add(recipeId, ingredientIds[MAX_INGREDIENTS - 1]).expect(201);
    expect(await countLines(recipeId)).toBe(MAX_INGREDIENTS);

    const refused = await add(recipeId, ingredientIds[MAX_INGREDIENTS]).expect(
      400,
    );
    expect(body<ErrorResponse>(refused).message).toBe(MESSAGE);
    expect(await countLines(recipeId)).toBe(MAX_INGREDIENTS);
    expect(
      await prisma.recipeIngredient.count({
        where: { recipeId, ingredientId: ingredientIds[MAX_INGREDIENTS] },
      }),
    ).toBe(0);
  });

  it('supprimer une ligne ramène sous la borne : l’ajout repasse', async () => {
    const recipeId = await recipeWithLines(MAX_INGREDIENTS);
    await add(recipeId, ingredientIds[MAX_INGREDIENTS]).expect(400);

    await request(server)
      .delete(`/recipes/${recipeId}/ingredients/${ingredientIds[0]}`)
      .set(authWith(token))
      .expect(204);
    await add(recipeId, ingredientIds[MAX_INGREDIENTS]).expect(201);
    expect(await countLines(recipeId)).toBe(MAX_INGREDIENTS);
  });

  it('un ingrédient déjà dans la recette pleine reste un 409 (doublon testé avant le plafond)', async () => {
    const recipeId = await recipeWithLines(MAX_INGREDIENTS);

    const res = await add(recipeId, ingredientIds[0]).expect(409);
    expect(body<ErrorResponse>(res).message).toBe(
      'Cet ingrédient est déjà dans la recette',
    );
    expect(await countLines(recipeId)).toBe(MAX_INGREDIENTS);
  });

  it('les refus d’avant le plafond ne changent pas sur une recette pleine (404, 403, 403, 400)', async () => {
    const recipeId = await recipeWithLines(MAX_INGREDIENTS);

    await add('00000000-0000-4000-8000-000000000000', ingredientIds[0]).expect(
      404,
    );
    // Recette d'un autre utilisateur.
    await add(recipeId, ingredientIds[MAX_INGREDIENTS], otherToken).expect(403);
    // Ingrédient d'un autre utilisateur.
    await add(recipeId, foreignIngredientId).expect(403);
    // Unité incompatible : refusée sur l'unité, pas sur le plafond.
    const unit = await request(server)
      .post(`/recipes/${recipeId}/ingredients`)
      .set(authWith(token))
      .send({
        ingredientId: ingredientIds[MAX_INGREDIENTS],
        quantity: 1,
        unit: 'L',
      })
      .expect(400);
    expect(body<ErrorResponse>(unit).message).not.toBe(MESSAGE);
    expect(await countLines(recipeId)).toBe(MAX_INGREDIENTS);
  });

  it('deux ajouts simultanés à 99 lignes : un seul réussit, la recette finit à 100', async () => {
    const recipeId = await recipeWithLines(MAX_INGREDIENTS - 1);

    const results = await Promise.all([
      add(recipeId, ingredientIds[MAX_INGREDIENTS - 1]),
      add(recipeId, ingredientIds[MAX_INGREDIENTS]),
    ]);

    const statuses = results.map((res) => res.status).sort();
    expect(statuses).toEqual([201, 400]);
    const refused = results.find((res) => res.status === 400);
    expect(body<ErrorResponse>(refused as request.Response).message).toBe(
      MESSAGE,
    );
    expect(await countLines(recipeId)).toBe(MAX_INGREDIENTS);
  });

  describe('recette déjà au-dessus de la borne (créée avant le plafond)', () => {
    it('refuse l’ajout, mais la lecture, la modification et la suppression d’une ligne restent possibles', async () => {
      const recipeId = await recipeWithLines(MAX_INGREDIENTS + 1);

      const refused = await add(recipeId, ingredientIds[MAX_INGREDIENTS + 1]);
      expect(refused.status).toBe(400);
      expect(body<ErrorResponse>(refused).message).toBe(MESSAGE);
      expect(await countLines(recipeId)).toBe(MAX_INGREDIENTS + 1);

      const read = await request(server)
        .get(`/recipes/${recipeId}`)
        .set(authWith(token))
        .expect(200);
      expect(
        body<{ recipeIngredients: unknown[] }>(read).recipeIngredients,
      ).toHaveLength(MAX_INGREDIENTS + 1);

      const patched = await request(server)
        .patch(`/recipes/${recipeId}/ingredients/${ingredientIds[1]}`)
        .set(authWith(token))
        .send({ quantity: 7 })
        .expect(200);
      expect(body<{ quantity: number }>(patched).quantity).toBe(7);

      await request(server)
        .delete(`/recipes/${recipeId}/ingredients/${ingredientIds[0]}`)
        .set(authWith(token))
        .expect(204);
      expect(await countLines(recipeId)).toBe(MAX_INGREDIENTS);

      // Encore à la borne : l'ajout reste refusé jusqu'à une nouvelle suppression.
      await add(recipeId, ingredientIds[MAX_INGREDIENTS + 1]).expect(400);
      await request(server)
        .delete(`/recipes/${recipeId}/ingredients/${ingredientIds[2]}`)
        .set(authWith(token))
        .expect(204);
      await add(recipeId, ingredientIds[MAX_INGREDIENTS + 1]).expect(201);
      expect(await countLines(recipeId)).toBe(MAX_INGREDIENTS);
    });
  });
});
