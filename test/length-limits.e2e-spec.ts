import { Test, TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureBodyParsers } from '../src/common/body-parsers';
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
  title: string;
  description: string | null;
  steps: Array<{ stepOrder: number; instruction: string }>;
}

const TITLE_MAX = 200;
const DESCRIPTION_MAX = 2000;
const STEP_MAX = 2000;
const NAME_MAX = 120;

const MESSAGES = {
  title: 'Le titre ne peut pas dépasser 200 caractères',
  description: 'La description ne peut pas dépasser 2000 caractères',
  instruction: "L'instruction ne peut pas dépasser 2000 caractères",
  name: 'Le nom ne peut pas dépasser 120 caractères',
};

const text = (length: number) => 'a'.repeat(length);

// Ticket #133 : bornes de longueur des textes libres, à la création et à la
// modification, en saisie manuelle comme en import.
describe('Longueur des textes libres (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let server: App;
  let token: string;
  let userId: string;

  const uniqueSuffix = Date.now().toString().slice(-8);
  const user = {
    email: `e2e-limites-${uniqueSuffix}@test.local`,
    pseudo: `e2elim${uniqueSuffix}`,
    password: 'motdepasse123',
  };

  // Limiteurs de débit : une IP source distincte par requête (`trust proxy`).
  let requestCount = 0;
  const nextIp = () => `10.5.${requestCount >> 8}.${requestCount++ & 255}`;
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
  });

  afterAll(async () => {
    await redis.deleteByPrefix(`recipes:${userId}:`);
    // Recettes et ingrédients partent en cascade avec l'utilisateur de test.
    await prisma.user.deleteMany({ where: { email: user.email } });
    await app.close();
  });

  const post = (path: string, payload: object) =>
    request(server).post(path).set(auth()).send(payload);
  const patch = (path: string, payload: object) =>
    request(server).patch(path).set(auth()).send(payload);
  const put = (path: string, payload: object) =>
    request(server).put(path).set(auth()).send(payload);

  const countRecipes = () => prisma.recipe.count({ where: { userId } });
  const countIngredients = () => prisma.ingredient.count({ where: { userId } });

  const createRecipe = async (payload: object = { title: 'Gratin' }) =>
    body<RecipeResponse>(await post('/recipes', payload).expect(201));

  // Les erreurs d'un objet imbriqué (étape, ligne d'ingrédient) sont préfixées
  // par leur chemin (« steps.0. ») : seul le message en français est vérifié.
  const expectMessage = (res: request.Response, message: string) => {
    const messages = body<ErrorResponse>(res).message;
    expect(Array.isArray(messages)).toBe(true);
    expect(messages).toHaveLength(1);
    expect((messages as string[])[0].endsWith(message)).toBe(true);
  };

  describe('création d’une recette (POST /recipes)', () => {
    it('accepte un titre de 200 caractères et refuse 201 (400, message français)', async () => {
      const ok = await createRecipe({ title: text(TITLE_MAX) });
      expect(ok.title).toHaveLength(TITLE_MAX);

      const before = await countRecipes();
      const res = await post('/recipes', {
        title: text(TITLE_MAX + 1),
      }).expect(400);
      expectMessage(res, MESSAGES.title);
      expect(await countRecipes()).toBe(before);
    });

    it('accepte une description de 2000 caractères et refuse 2001', async () => {
      const ok = await createRecipe({
        title: 'Tarte',
        description: text(DESCRIPTION_MAX),
      });
      expect(ok.description).toHaveLength(DESCRIPTION_MAX);

      const before = await countRecipes();
      const res = await post('/recipes', {
        title: 'Tarte',
        description: text(DESCRIPTION_MAX + 1),
      }).expect(400);
      expectMessage(res, MESSAGES.description);
      expect(await countRecipes()).toBe(before);
    });

    it('accepte une instruction de 2000 caractères et refuse 2001', async () => {
      const ok = await createRecipe({
        title: 'Soupe',
        steps: [{ stepOrder: 1, instruction: text(STEP_MAX) }],
      });
      expect(ok.steps[0].instruction).toHaveLength(STEP_MAX);

      const before = await countRecipes();
      const res = await post('/recipes', {
        title: 'Soupe',
        steps: [{ stepOrder: 1, instruction: text(STEP_MAX + 1) }],
      }).expect(400);
      expectMessage(res, MESSAGES.instruction);
      expect(await countRecipes()).toBe(before);
    });

    it('mesure la valeur nettoyée : balisage et espaces ne comptent pas', async () => {
      const ok = await createRecipe({
        title: `  <b>${text(TITLE_MAX)}</b>  `,
      });
      expect(ok.title).toHaveLength(TITLE_MAX);
    });
  });

  describe('modification d’une recette (PATCH et PUT)', () => {
    it('PATCH : titre à 200 accepté, à 201 refusé, titre inchangé', async () => {
      const recipe = await createRecipe();
      const ok = await patch(`/recipes/${recipe.id}`, {
        title: text(TITLE_MAX),
      }).expect(200);
      expect(body<RecipeResponse>(ok).title).toHaveLength(TITLE_MAX);

      const res = await patch(`/recipes/${recipe.id}`, {
        title: text(TITLE_MAX + 1),
      }).expect(400);
      expectMessage(res, MESSAGES.title);
      const stored = await prisma.recipe.findUnique({
        where: { id: recipe.id },
      });
      expect(stored?.title).toHaveLength(TITLE_MAX);
    });

    it('PATCH : description à 2000 acceptée, à 2001 refusée', async () => {
      const recipe = await createRecipe();
      await patch(`/recipes/${recipe.id}`, {
        description: text(DESCRIPTION_MAX),
      }).expect(200);

      const res = await patch(`/recipes/${recipe.id}`, {
        description: text(DESCRIPTION_MAX + 1),
      }).expect(400);
      expectMessage(res, MESSAGES.description);
    });

    it('PUT /recipes/:id/steps : instruction à 2000 acceptée, à 2001 refusée, étapes inchangées', async () => {
      const recipe = await createRecipe({
        title: 'Cake',
        steps: [{ stepOrder: 1, instruction: 'Mélanger' }],
      });
      await put(`/recipes/${recipe.id}/steps`, {
        steps: [{ stepOrder: 1, instruction: text(STEP_MAX) }],
      }).expect(200);

      const res = await put(`/recipes/${recipe.id}/steps`, {
        steps: [
          { stepOrder: 1, instruction: 'Mélanger' },
          { stepOrder: 2, instruction: text(STEP_MAX + 1) },
        ],
      }).expect(400);
      expectMessage(res, MESSAGES.instruction);
      const steps = await prisma.recipeStep.findMany({
        where: { recipeId: recipe.id },
      });
      expect(steps).toHaveLength(1);
      expect(steps[0].instruction).toHaveLength(STEP_MAX);
    });
  });

  describe('création d’un ingrédient (POST /ingredients)', () => {
    it('accepte un nom de 120 caractères et refuse 121 (400, message français)', async () => {
      await post('/ingredients', {
        name: text(NAME_MAX),
        defaultUnit: 'G',
      }).expect(201);

      const before = await countIngredients();
      const res = await post('/ingredients', {
        name: text(NAME_MAX + 1),
        defaultUnit: 'G',
      }).expect(400);
      expectMessage(res, MESSAGES.name);
      expect(await countIngredients()).toBe(before);
    });
  });

  describe('import (POST /recipes/import/confirm), mêmes valeurs que la saisie manuelle', () => {
    const draft = (overrides: object = {}) => ({
      title: 'Import',
      ingredients: [{ name: 'Farine', quantity: 100, unit: 'G' }],
      ...overrides,
    });

    it('accepte les valeurs exactement à la borne', async () => {
      const res = await post(
        '/recipes/import/confirm',
        draft({
          title: text(TITLE_MAX),
          description: text(DESCRIPTION_MAX),
          ingredients: [
            { name: `B${text(NAME_MAX - 1)}`, quantity: 1, unit: 'G' },
          ],
          steps: [{ stepOrder: 1, instruction: text(STEP_MAX) }],
        }),
      ).expect(201);
      expect(body<RecipeResponse>(res).title).toHaveLength(TITLE_MAX);
    });

    it.each([
      ['titre', { title: text(TITLE_MAX + 1) }, MESSAGES.title],
      [
        'description',
        { description: text(DESCRIPTION_MAX + 1) },
        MESSAGES.description,
      ],
      [
        'instruction',
        { steps: [{ stepOrder: 1, instruction: text(STEP_MAX + 1) }] },
        MESSAGES.instruction,
      ],
      [
        'nom d’ingrédient',
        {
          ingredients: [{ name: `C${text(NAME_MAX)}`, quantity: 1, unit: 'G' }],
        },
        MESSAGES.name,
      ],
    ])(
      'refuse un %s trop long en 400 avec le même message, sans rien écrire',
      async (_champ, overrides, message) => {
        const recipes = await countRecipes();
        const ingredients = await countIngredients();
        const res = await post(
          '/recipes/import/confirm',
          draft(overrides),
        ).expect(400);
        expectMessage(res, message);
        expect(await countRecipes()).toBe(recipes);
        expect(await countIngredients()).toBe(ingredients);
      },
    );
  });
});
