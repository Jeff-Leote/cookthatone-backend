import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Test, TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Prisma, Unit } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureBodyParsers } from '../src/common/body-parsers';
import { ConfirmConcurrencyService } from '../src/recipe-import/services/confirm-concurrency.service';
import { PrismaService } from '../src/prisma/services/prisma.service';
import { RedisService } from '../src/redis/services/redis.service';
import { EmailService } from '../src/email/services/email.service';
import { URL_FETCH_TRANSPORT } from '../src/url-fetcher/url-fetcher.constants';
import type {
  TransportRequest,
  TransportResponse,
  UrlFetchTransport,
} from '../src/url-fetcher/transport/url-fetch-transport';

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
interface CreatedIngredient {
  id: string;
  name: string;
}
interface RecipeLine {
  ingredientId: string;
  quantity: number;
  unit: string;
  ingredient: { id: string; name: string };
}
interface ConfirmResponse {
  id: string;
  title: string;
  sourceUrl: string | null;
  recipeIngredients: RecipeLine[];
  steps: Array<{ stepOrder: number; instruction: string }>;
  createdIngredients: CreatedIngredient[];
}
interface PreviewResponse {
  draft: {
    title: string;
    sourceUrl?: string;
    ingredients: Array<{
      ingredientId: string | null;
      quantity: number | null;
      unit: string;
      name: string;
      rawText: string;
      toCreate: boolean;
      unitMismatch: boolean;
    }>;
    steps: Array<{ stepOrder: number; instruction: string }>;
  };
}

const SIMPLE_URL = 'https://cuisine-zoe.example/gateau-yaourt';
const SIMPLE_PAGE = readFileSync(
  join(__dirname, 'fixtures/recettes/recette-simple.html'),
  'utf8',
);

// Transport factice : aucun appel réseau, la page vient de la fixture.
class FakeTransport implements UrlFetchTransport {
  request({ url }: TransportRequest): Promise<TransportResponse> {
    if (url.href !== SIMPLE_URL) {
      return Promise.reject(new Error('hôte injoignable (simulé)'));
    }
    const bytes = Buffer.from(SIMPLE_PAGE, 'utf8');
    return Promise.resolve({
      statusCode: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: (async function* () {
        await Promise.resolve();
        yield bytes;
      })(),
      destroy: () => undefined,
    });
  }
}

// Confirmation d'un import (B#88) : l'application est démarrée en entière contre
// la base et Redis locaux ; seuls l'envoi d'e-mails et le réseau sont simulés.
describe("Recettes : confirmation d'un import (e2e)", () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let server: App;

  const uniqueSuffix = Date.now().toString().slice(-8);
  const makeUser = (tag: string) => ({
    email: `e2e-confirm-${tag}-${uniqueSuffix}@test.local`,
    pseudo: `e2ecnf${tag}${uniqueSuffix}`,
    password: 'motdepasse123',
  });
  const users = {
    main: makeUser('a'),
    other: makeUser('b'),
    flow: makeUser('f'),
  };
  type Who = keyof typeof users;
  const tokens: Record<Who, string> = { main: '', other: '', flow: '' };
  const ids: Record<Who, string> = { main: '', other: '', flow: '' };

  // Limiteurs de débit : une IP source distincte par requête (voir `trust proxy`).
  let requestCount = 0;
  const nextIp = () => `10.3.${requestCount >> 8}.${requestCount++ & 255}`;
  const authHeaders = (who: Who) => ({
    Authorization: `Bearer ${tokens[who]}`,
    'X-Forwarded-For': nextIp(),
  });
  const confirm = (who: Who, payload: unknown) =>
    request(server)
      .post('/recipes/import/confirm')
      .set(authHeaders(who))
      .send(payload as object);

  const counts = async (who: Who) => ({
    recipes: await prisma.recipe.count({ where: { userId: ids[who] } }),
    ingredients: await prisma.ingredient.count({ where: { userId: ids[who] } }),
  });

  let butterId = '';
  let secretId = '';

  beforeAll(async () => {
    const moduleFixture: TestingModule = await Test.createTestingModule({
      imports: [AppModule],
    })
      .overrideProvider(EmailService)
      .useValue({
        sendVerificationEmail: () => Promise.resolve(),
        sendInsufficientStockEmail: () => Promise.resolve(),
      })
      .overrideProvider(URL_FETCH_TRANSPORT)
      .useValue(new FakeTransport())
      .compile();

    const nestApp =
      moduleFixture.createNestApplication<NestExpressApplication>();
    nestApp.set('trust proxy', 1);
    // Mêmes limites de corps qu'en production (main.ts).
    configureBodyParsers(nestApp);
    app = nestApp;
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    server = app.getHttpServer();
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);

    for (const key of Object.keys(users) as Who[]) {
      const user = users[key];
      await request(server)
        .post('/auth/register')
        .set('X-Forwarded-For', nextIp())
        .send(user)
        .expect(201);
      const row = await prisma.user.update({
        where: { email: user.email },
        data: { emailVerified: true },
      });
      ids[key] = row.id;
      const login = await request(server)
        .post('/auth/login')
        .set('X-Forwarded-For', nextIp())
        .send(user);
      tokens[key] = body<AuthResponse>(login).access_token;
    }

    // Catalogue de l'utilisateur principal : « farine » est une ancienne donnée en
    // minuscules ; « Secret » appartient à l'autre utilisateur.
    await prisma.ingredient.createMany({
      data: [
        { userId: ids.main, name: 'farine', defaultUnit: Unit.G },
        { userId: ids.main, name: 'Beurre', defaultUnit: Unit.G },
        { userId: ids.main, name: 'Crème fraîche', defaultUnit: Unit.G },
        { userId: ids.other, name: 'Secret', defaultUnit: Unit.G },
        { userId: ids.flow, name: 'Farine', defaultUnit: Unit.G },
      ],
    });
    butterId = (
      await prisma.ingredient.findFirstOrThrow({
        where: { userId: ids.main, name: 'Beurre' },
      })
    ).id;
    secretId = (
      await prisma.ingredient.findFirstOrThrow({
        where: { userId: ids.other, name: 'Secret' },
      })
    ).id;
  });

  afterAll(async () => {
    for (const id of Object.values(ids)) {
      await redis.deleteByPrefix(`import:quota:${id}:`);
      await redis.deleteByPrefix(`recipes:${id}:`);
    }
    // Recettes et ingrédients partent en cascade avec les utilisateurs de test.
    await prisma.user.deleteMany({
      where: { email: { in: Object.values(users).map((u) => u.email) } },
    });
    await app.close();
  });

  it('refuse un appel sans jeton (401) et ne crée rien', async () => {
    const before = await counts('main');

    await request(server)
      .post('/recipes/import/confirm')
      .set('X-Forwarded-For', nextIp())
      .send({
        title: 'T',
        ingredients: [{ name: 'Sel', quantity: 1, unit: 'G' }],
      })
      .expect(401);

    expect(await counts('main')).toEqual(before);
  });

  describe('succès', () => {
    let result: ConfirmResponse;
    let before: Awaited<ReturnType<typeof counts>>;

    beforeAll(async () => {
      before = await counts('main');
      // Brouillon comme l'écran de relecture l'enverra : les champs propres à
      // l'aperçu (rawText, toCreate, unitMismatch) sont retirés par le serveur.
      const res = await confirm('main', {
        title: 'tarte  maison',
        description: 'Une <b>tarte</b>.',
        servings: 6,
        prepTimeMin: 15,
        cookTimeMin: 40,
        sourceUrl: 'https://exemple.fr/tarte?a=1&b=2',
        ingredients: [
          {
            ingredientId: butterId,
            name: null,
            quantity: 100,
            unit: 'G',
            rawText: '100 g de beurre',
            toCreate: false,
            unitMismatch: false,
          },
          { name: 'Farine', quantity: 200, unit: 'G' },
          { name: 'lait entier', quantity: 25, unit: 'CL' },
          { ingredientId: null, name: 'sucre roux', quantity: 50, unit: 'G' },
        ],
        steps: [
          { stepOrder: 2, instruction: 'Cuire <i>30</i> minutes.' },
          { stepOrder: 1, instruction: 'Étaler la pâte.' },
        ],
      }).expect(201);
      result = body<ConfirmResponse>(res);
    });

    it('renvoie la recette créée et la liste des ingrédients créés (majuscule initiale)', () => {
      expect(result).toMatchObject({
        title: 'Tarte maison',
        sourceUrl: 'https://exemple.fr/tarte?a=1&b=2',
      });
      expect(result.createdIngredients.map((i) => i.name)).toEqual([
        'Lait entier',
        'Sucre roux',
      ]);
      expect(result.recipeIngredients).toHaveLength(4);
    });

    it('réutilise l’ancien « farine » en minuscules : aucun doublon, 2 ingrédients de plus seulement', async () => {
      const after = await counts('main');

      expect(after.ingredients).toBe(before.ingredients + 2);
      expect(after.recipes).toBe(before.recipes + 1);
      const farines = await prisma.ingredient.findMany({
        where: {
          userId: ids.main,
          name: { in: ['farine', 'Farine'] },
        },
      });
      expect(farines.map((f) => f.name)).toEqual(['farine']);
      const line = result.recipeIngredients.find(
        (l) => l.ingredientId === farines[0].id,
      );
      expect(line).toMatchObject({ quantity: 200, unit: 'G' });
    });

    it('enregistre une recette lisible par GET /recipes/:id (adresse source, étapes assainies et triées)', async () => {
      const res = await request(server)
        .get(`/recipes/${result.id}`)
        .set(authHeaders('main'))
        .expect(200);

      const recipe = body<ConfirmResponse>(res);
      expect(recipe).toMatchObject({
        title: 'Tarte maison',
        sourceUrl: 'https://exemple.fr/tarte?a=1&b=2',
      });
      expect(recipe.steps).toEqual([
        expect.objectContaining({
          stepOrder: 1,
          instruction: 'Étaler la pâte.',
        }),
        expect.objectContaining({
          stepOrder: 2,
          instruction: 'Cuire 30 minutes.',
        }),
      ]);
      expect(
        recipe.recipeIngredients.map((l) => l.ingredient.name).sort(),
      ).toEqual(['Beurre', 'Lait entier', 'Sucre roux', 'farine']);
    });
  });

  it('montre la nouvelle recette dans GET /recipes juste après (cache vidé)', async () => {
    // Remplit le cache de la liste avant la confirmation.
    const first = await request(server)
      .get('/recipes')
      .set(authHeaders('other'))
      .expect(200);
    expect(body<Array<{ id: string }>>(first)).toEqual([]);

    const created = await confirm('other', {
      title: 'Soupe',
      ingredients: [{ name: 'poireau', quantity: 2, unit: 'PIECE' }],
    }).expect(201);

    const second = await request(server)
      .get('/recipes')
      .set(authHeaders('other'))
      .expect(200);
    expect(body<Array<{ id: string }>>(second).map((r) => r.id)).toEqual([
      body<ConfirmResponse>(created).id,
    ]);
  });

  it('rapproche un nom malgré les accents, la casse et le pluriel', async () => {
    const before = await counts('main');

    const res = await confirm('main', {
      title: 'Gratin',
      ingredients: [{ name: 'CREME FRAICHE', quantity: 20, unit: 'G' }],
    }).expect(201);

    expect(body<ConfirmResponse>(res).createdIngredients).toEqual([]);
    expect((await counts('main')).ingredients).toBe(before.ingredients);
  });

  it('fusionne deux lignes du même ingrédient dans la même unité', async () => {
    const res = await confirm('main', {
      title: 'Pâte',
      ingredients: [
        { name: 'Farine', quantity: 100, unit: 'G' },
        { ingredientId: butterId, quantity: 10, unit: 'G' },
        { name: 'farines', quantity: 50, unit: 'G' },
      ],
    }).expect(201);

    const lines = body<ConfirmResponse>(res).recipeIngredients;
    expect(lines).toHaveLength(2);
    expect(lines.find((l) => l.ingredient.name === 'farine')?.quantity).toBe(
      150,
    );
  });

  describe('tout ou rien', () => {
    it('une unité incompatible avec un ingrédient existant ne laisse ni recette ni ingrédient', async () => {
      const before = await counts('main');

      const res = await confirm('main', {
        title: 'Échec',
        ingredients: [
          { name: 'Poivre noir', quantity: 1, unit: 'PINCEE' },
          { name: 'Cannelle', quantity: 1, unit: 'G' },
          { ingredientId: butterId, quantity: 2, unit: 'PIECE' },
        ],
      }).expect(400);

      expect(body<ErrorResponse>(res).message).toContain(
        "L'unité pièce n'est pas compatible avec « Beurre » (g)",
      );
      expect(await counts('main')).toEqual(before);
      expect(
        await prisma.ingredient.count({
          where: {
            userId: ids.main,
            name: { in: ['Poivre noir', 'Cannelle'] },
          },
        }),
      ).toBe(0);
    });

    it('l’ingrédient d’un autre utilisateur est refusé (403) sans rien créer', async () => {
      const before = await counts('main');

      const res = await confirm('main', {
        title: 'Intrusion',
        ingredients: [
          { name: 'Nouveau machin', quantity: 1, unit: 'G' },
          { ingredientId: secretId, quantity: 1, unit: 'G' },
        ],
      }).expect(403);

      expect(body<ErrorResponse>(res).message).toBe(
        "Tu n'as pas accès à cette ressource",
      );
      expect(await counts('main')).toEqual(before);
    });

    it('le même ingrédient en deux unités est refusé (400) sans rien créer', async () => {
      const before = await counts('main');

      const res = await confirm('main', {
        title: 'Doublon',
        ingredients: [
          { name: 'Levure', quantity: 1, unit: 'G' },
          { name: 'levure', quantity: 1, unit: 'KG' },
        ],
      }).expect(400);

      expect(body<ErrorResponse>(res).message).toContain(
        'désignent le même ingrédient avec des unités différentes',
      );
      expect(await counts('main')).toEqual(before);
    });

    it('deux étapes de même numéro sont refusées (400) sans rien créer', async () => {
      const before = await counts('main');

      await confirm('main', {
        title: 'Étapes',
        ingredients: [{ name: 'Safran', quantity: 1, unit: 'PINCEE' }],
        steps: [
          { stepOrder: 1, instruction: 'A' },
          { stepOrder: 1, instruction: 'B' },
        ],
      }).expect(400);

      expect(await counts('main')).toEqual(before);
    });
  });

  describe('validation', () => {
    it.each([
      ['une adresse javascript:', { sourceUrl: 'javascript:alert(1)' }],
      [
        'des identifiants dans l’adresse',
        { sourceUrl: 'https://u:p@exemple.fr' },
      ],
      ['un titre vide', { title: '' }],
      ['aucun ingrédient', { ingredients: [] }],
      [
        'un identifiant et un nom ensemble',
        {
          ingredients: [
            {
              ingredientId: '123e4567-e89b-42d3-a456-426614174000',
              name: 'Sel',
              quantity: 1,
              unit: 'G',
            },
          ],
        },
      ],
      [
        'une ligne sans identifiant ni nom',
        { ingredients: [{ quantity: 1, unit: 'G' }] },
      ],
      [
        'une quantité nulle',
        { ingredients: [{ name: 'Sel', quantity: 0, unit: 'G' }] },
      ],
      [
        'une unité inconnue',
        { ingredients: [{ name: 'Sel', quantity: 1, unit: 'LITRE' }] },
      ],
    ])('refuse %s (400) sans rien créer', async (_label, patch) => {
      const before = await counts('main');
      const valid = {
        title: 'Valide',
        ingredients: [{ name: 'Sel fin', quantity: 1, unit: 'G' }],
      };

      const res = await confirm('main', { ...valid, ...patch }).expect(400);

      expect(Array.isArray(body<ErrorResponse>(res).message)).toBe(true);
      expect(await counts('main')).toEqual(before);
    });

    it('donne le message en français pour une adresse source refusée', async () => {
      const res = await confirm('main', {
        title: 'Adresse',
        sourceUrl: 'javascript:alert(1)',
        ingredients: [{ name: 'Sel', quantity: 1, unit: 'G' }],
      }).expect(400);

      expect(body<ErrorResponse>(res).message).toEqual([
        "L'adresse de la source doit être une URL http ou https valide, sans identifiants (2048 caractères au plus)",
      ]);
    });
  });

  describe('taille du corps', () => {
    const longDraft = (steps: number, length: number) => ({
      title: 'Recette détaillée',
      ingredients: [{ name: 'Sel de Guérande', quantity: 1, unit: 'G' }],
      steps: Array.from({ length: steps }, (_, i) => ({
        stepOrder: i + 1,
        instruction: 'é'.repeat(length),
      })),
    });
    const bytes = (value: unknown) =>
      Buffer.byteLength(JSON.stringify(value), 'utf8');

    it('accepte un brouillon détaillé de plus de 10 Ko sur la route de confirmation', async () => {
      const draft = longDraft(25, 400);
      expect(bytes(draft)).toBeGreaterThan(10 * 1024);

      const res = await confirm('main', draft).expect(201);

      expect(body<ConfirmResponse>(res).steps).toHaveLength(25);
    });

    it('garde la limite de 10 Ko ailleurs, par exemple sur POST /recipes (413)', async () => {
      const draft = longDraft(25, 400);

      await request(server)
        .post('/recipes')
        .set(authHeaders('main'))
        .send({ title: draft.title, steps: draft.steps })
        .expect(413);
    });

    it('refuse en 413 un corps de plus de 64 Ko, sans rien créer', async () => {
      const before = await counts('main');
      const draft = longDraft(100, 700);
      expect(bytes(draft)).toBeGreaterThan(64 * 1024);

      await confirm('main', draft).expect(413);

      expect(await counts('main')).toEqual(before);
    });
  });

  describe('identifiants et noms d’ingrédient', () => {
    it('un UUID v4 valide mais inexistant donne 404 et celui d’un autre utilisateur 403, sans nom ni détail', async () => {
      const before = await counts('main');

      const unknown = await confirm('main', {
        title: 'Inconnu',
        ingredients: [{ ingredientId: randomUUID(), quantity: 1, unit: 'G' }],
      });
      const foreign = await confirm('main', {
        title: 'Étranger',
        ingredients: [{ ingredientId: secretId, quantity: 1, unit: 'G' }],
      });

      expect(unknown.status).toBe(404);
      expect(body<ErrorResponse>(unknown).message).toBe(
        'Ingrédient introuvable',
      );
      expect(foreign.status).toBe(403);
      expect(body<ErrorResponse>(foreign).message).toBe(
        "Tu n'as pas accès à cette ressource",
      );
      expect(JSON.stringify(foreign.body)).not.toContain('Secret');
      expect(await counts('main')).toEqual(before);
    });

    it.each([
      ['un identifiant mal formé', { ingredientId: 'pas-un-uuid' }],
      ['un identifiant vide', { ingredientId: '' }],
      [
        'un identifiant UUID v1',
        { ingredientId: '123e4567-e89b-12d3-a456-426614174000' },
      ],
      [
        'un identifiant et un nom vide',
        { ingredientId: '123e4567-e89b-42d3-a456-426614174000', name: '' },
      ],
      ['un identifiant et un nom null', { ingredientId: null, name: null }],
      ['un nom vide', { name: '' }],
      ['un nom null sans identifiant', { name: null }],
      ['un nom fait d’espaces seulement', { name: '   ' }],
      ['un nom qui n’est pas une chaîne', { name: 42 }],
      ['un nom de plus de 120 caractères', { name: 'a'.repeat(121) }],
    ])('refuse %s (400) sans rien créer', async (_label, patch) => {
      const before = await counts('main');

      const res = await confirm('main', {
        title: 'Lignes',
        ingredients: [{ quantity: 1, unit: 'G', ...patch }],
      }).expect(400);

      expect(Array.isArray(body<ErrorResponse>(res).message)).toBe(true);
      expect(await counts('main')).toEqual(before);
    });
  });

  describe('bornes du brouillon', () => {
    const line = { name: 'Sel gris', unit: 'G' };
    const valid = {
      title: 'Bornes',
      ingredients: [{ ...line, quantity: 1 }],
    };

    it.each([
      ['une quantité négative', { ingredients: [{ ...line, quantity: -1 }] }],
      [
        'une quantité en chaîne',
        { ingredients: [{ ...line, quantity: 'abc' }] },
      ],
      [
        'une quantité numérique en chaîne',
        { ingredients: [{ ...line, quantity: '2' }] },
      ],
      ['une quantité null', { ingredients: [{ ...line, quantity: null }] }],
      [
        'une quantité de 1e308',
        { ingredients: [{ ...line, quantity: 1e308 }] },
      ],
      [
        'une quantité au-dessus du plafond',
        { ingredients: [{ ...line, quantity: 1_000_001 }] },
      ],
      [
        '101 ingrédients',
        {
          ingredients: Array.from({ length: 101 }, (_, i) => ({
            name: `Ingrédient ${i}`,
            quantity: 1,
            unit: 'G',
          })),
        },
      ],
      [
        '101 étapes',
        {
          steps: Array.from({ length: 101 }, (_, i) => ({
            stepOrder: (i % 100) + 1,
            instruction: 'Mélanger.',
          })),
        },
      ],
      [
        'une étape numérotée 0',
        { steps: [{ stepOrder: 0, instruction: 'A' }] },
      ],
      [
        'une étape numérotée 101',
        { steps: [{ stepOrder: 101, instruction: 'A' }] },
      ],
      [
        'une étape numérotée -1',
        { steps: [{ stepOrder: -1, instruction: 'A' }] },
      ],
      [
        'une étape numérotée 1,5',
        { steps: [{ stepOrder: 1.5, instruction: 'A' }] },
      ],
    ])('refuse %s (400) sans rien créer', async (_label, patch) => {
      const before = await counts('main');

      const res = await confirm('main', { ...valid, ...patch }).expect(400);

      expect(Array.isArray(body<ErrorResponse>(res).message)).toBe(true);
      expect(await counts('main')).toEqual(before);
    });

    it('accepte 100 ingrédients et 100 étapes, les maxima', async () => {
      const res = await confirm('main', {
        title: 'Maxima',
        ingredients: Array.from({ length: 100 }, (_, i) => ({
          name: `Maxima ${i}`,
          quantity: 1,
          unit: 'G',
        })),
        steps: Array.from({ length: 100 }, (_, i) => ({
          stepOrder: i + 1,
          instruction: 'Mélanger.',
        })),
      }).expect(201);

      expect(body<ConfirmResponse>(res).recipeIngredients).toHaveLength(100);
      expect(body<ConfirmResponse>(res).steps).toHaveLength(100);
    });
  });

  describe('quantités totales après fusion', () => {
    it('refuse (400) deux lignes de 0,0001 : le total arrondi vaudrait 0', async () => {
      const before = await counts('main');

      const res = await confirm('main', {
        title: 'Total nul',
        ingredients: [
          { name: 'Cardamome', quantity: 0.0001, unit: 'G' },
          { name: 'cardamome', quantity: 0.0001, unit: 'G' },
        ],
      }).expect(400);

      expect(body<ErrorResponse>(res).message).toBe(
        "La quantité totale de « Cardamome » n'est pas valide",
      );
      expect(await counts('main')).toEqual(before);
    });

    it('refuse (400) deux lignes de 600 000 : le total dépasse le plafond, et nomme l’ingrédient existant', async () => {
      const before = await counts('main');

      const res = await confirm('main', {
        title: 'Total énorme',
        ingredients: [
          { ingredientId: butterId, quantity: 600_000, unit: 'G' },
          { ingredientId: butterId, quantity: 600_000, unit: 'G' },
        ],
      }).expect(400);

      expect(body<ErrorResponse>(res).message).toBe(
        "La quantité totale de « Beurre » n'est pas valide",
      );
      expect(await counts('main')).toEqual(before);
    });

    it('accepte une ligne seule de 1 000 000, le plafond', async () => {
      const res = await confirm('main', {
        title: 'Plafond',
        ingredients: [
          { ingredientId: butterId, quantity: 1_000_000, unit: 'G' },
        ],
      }).expect(201);

      expect(body<ConfirmResponse>(res).recipeIngredients[0].quantity).toBe(
        1_000_000,
      );
    });
  });

  describe('champs en trop et pollution', () => {
    it('ignore les champs inconnus, __proto__ et constructor : aucune pollution, userId du jeton', async () => {
      const raw =
        '{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted2":true}},' +
        `"userId":"${ids.other}","extra":1,"title":"Proto","ingredients":[` +
        '{"name":"Sel de mer","quantity":1,"unit":"G","__proto__":{"polluted3":true},"role":"admin"}]}';

      const res = await request(server)
        .post('/recipes/import/confirm')
        .set(authHeaders('main'))
        .set('Content-Type', 'application/json')
        .send(raw)
        .expect(201);

      const created = body<ConfirmResponse & { userId: string }>(res);
      expect(created.userId).toBe(ids.main);
      expect(created).not.toHaveProperty('extra');
      expect(created.recipeIngredients[0]).not.toHaveProperty('role');
      const probe: Record<string, unknown> = {};
      expect(probe.polluted).toBeUndefined();
      expect(probe.polluted2).toBeUndefined();
      expect(probe.polluted3).toBeUndefined();
      expect(Object.prototype).not.toHaveProperty('polluted');
      const row = await prisma.recipe.findUniqueOrThrow({
        where: { id: created.id },
      });
      expect(row.userId).toBe(ids.main);
    });
  });

  describe('texte libre assaini', () => {
    it('retire le HTML du titre, de la description, du nom d’ingrédient et des étapes', async () => {
      const res = await confirm('main', {
        title: '<b>soupe</b> <script>alert(1)</script>du jour',
        description: '<img src=x onerror=alert(1)>Douce <i>soupe</i>',
        ingredients: [
          {
            name: '<u>poireau</u> <script>x</script>vert',
            quantity: 2,
            unit: 'PIECE',
          },
        ],
        steps: [
          { stepOrder: 1, instruction: '<a href="javascript:x">Cuire</a>.' },
        ],
      }).expect(201);

      const created = body<ConfirmResponse & { description: string | null }>(
        res,
      );
      expect(created.title).toBe('Soupe du jour');
      expect(created.description).toBe('Douce soupe');
      expect(created.createdIngredients.map((i) => i.name)).toEqual([
        'Poireau vert',
      ]);
      expect(created.steps[0].instruction).toBe('Cuire.');
      const row = await prisma.recipe.findUniqueOrThrow({
        where: { id: created.id },
      });
      expect(`${row.title}${row.description}`).not.toMatch(/[<>]/);
    });
  });

  describe('confirmations simultanées', () => {
    it('deux confirmations du même nom neuf ne créent jamais de doublon : chaque réponse est 201 ou 409', async () => {
      const name = `Zeste de yuzu ${uniqueSuffix}`;
      const title = `Simultanées ${uniqueSuffix}`;
      const before = await counts('main');
      const attempt = () =>
        confirm('main', {
          title,
          ingredients: [{ name, quantity: 3, unit: 'G' }],
        });

      const responses = await Promise.all([attempt(), attempt()]);

      // Invariants seulement : l'ordre et le nombre de 409 ne sont pas figés.
      const statuses = responses.map((r) => r.status);
      expect(statuses.every((s) => s === 201 || s === 409)).toBe(true);
      const created = statuses.filter((s) => s === 201).length;
      expect(created).toBeGreaterThanOrEqual(1);
      expect(
        await prisma.ingredient.count({
          where: {
            userId: ids.main,
            name: { equals: name, mode: 'insensitive' },
          },
        }),
      ).toBe(1);
      expect(
        await prisma.recipe.count({ where: { userId: ids.main, title } }),
      ).toBe(created);
      const after = await counts('main');
      expect(after.recipes).toBe(before.recipes + created);
      expect(after.ingredients).toBe(before.ingredients + 1);
      const ingredientIds = new Set(
        responses
          .filter((r) => r.status === 201)
          .map(
            (r) => body<ConfirmResponse>(r).recipeIngredients[0].ingredientId,
          ),
      );
      expect(ingredientIds.size).toBe(1);
    });
  });

  describe('service occupé et délais', () => {
    const payload = (title: string) => ({
      title,
      ingredients: [{ name: `Ingrédient ${title}`, quantity: 1, unit: 'G' }],
    });

    it('répond 503 avec Retry-After au-delà de 3 confirmations simultanées, sans rien créer, puis reprend', async () => {
      const concurrency = app.get(ConfirmConcurrencyService);
      const held = [1, 2, 3].map(() => concurrency.tryAcquire());
      expect(held.every((release) => release !== null)).toBe(true);
      const before = await counts('main');

      try {
        const res = await confirm('main', payload('Occupé')).expect(503);

        expect(res.headers['retry-after']).toBe('2');
        expect(body<ErrorResponse>(res).message).toBe(
          'Le service est occupé, réessaie dans un instant',
        );
        expect(await counts('main')).toEqual(before);
      } finally {
        held.forEach((release) => release?.());
      }

      await confirm('main', payload('Libéré')).expect(201);
    });

    it('traduit un délai de transaction de la base (P2028) en 503 avec Retry-After, sans détail interne', async () => {
      const spy = jest
        .spyOn(prisma, '$transaction')
        .mockRejectedValueOnce(
          new Prisma.PrismaClientKnownRequestError(
            'Unable to start a transaction in the given time.',
            { code: 'P2028', clientVersion: 'test' },
          ),
        );
      const before = await counts('main');

      try {
        const res = await confirm('main', payload('Délai')).expect(503);

        expect(res.headers['retry-after']).toBe('2');
        expect(JSON.stringify(res.body)).not.toMatch(/transaction|Prisma/i);
        expect(await counts('main')).toEqual(before);
      } finally {
        spy.mockRestore();
      }
    });

    it('Redis muet : la réponse part au bout d’environ 2 s et la recette est bien créée', async () => {
      const spy = jest
        .spyOn(redis, 'deleteByPrefix')
        .mockImplementation(() => new Promise<void>(() => undefined));
      const before = await counts('main');

      try {
        const started = Date.now();
        const res = await confirm('main', payload('Redis muet')).expect(201);
        const elapsed = Date.now() - started;

        expect(elapsed).toBeGreaterThanOrEqual(1900);
        expect(elapsed).toBeLessThan(5000);
        expect(body<ConfirmResponse>(res).title).toBe('Redis muet');
        expect((await counts('main')).recipes).toBe(before.recipes + 1);
        expect(spy).toHaveBeenCalledTimes(1);
      } finally {
        spy.mockRestore();
      }
    });
  });

  describe('parcours complet : aperçu puis confirmation', () => {
    it('importe la page de la fixture après relecture (quantités complétées)', async () => {
      const preview = await request(server)
        .post('/recipes/import/preview')
        .set(authHeaders('flow'))
        .send({ url: SIMPLE_URL })
        .expect(200);
      const { draft } = body<PreviewResponse>(preview);
      const before = await counts('flow');

      // Ce que fera l'écran de relecture : une quantité sur chaque ligne, un nom
      // pour les lignes à créer, un identifiant pour les autres. Les champs en
      // trop (rawText, toCreate, unitMismatch) restent dans la charge utile.
      const confirmed = {
        ...draft,
        ingredients: draft.ingredients.map((line) => ({
          ...line,
          quantity: line.quantity ?? 1,
          name: line.toCreate ? line.name : undefined,
        })),
      };
      const toCreate = draft.ingredients.filter((l) => l.toCreate);
      expect(toCreate.length).toBeGreaterThan(0);

      const res = await confirm('flow', confirmed).expect(201);

      const created = body<ConfirmResponse>(res);
      expect(created.createdIngredients.map((i) => i.name).sort()).toEqual(
        toCreate.map((l) => l.name).sort(),
      );
      expect(created.title).toBe('Gâteau moelleux au yaourt');
      expect(created.sourceUrl).toBe(SIMPLE_URL);
      // « Farine » existait déjà : l'aperçu l'a rapprochée, rien n'est dupliqué.
      expect(
        await prisma.ingredient.count({
          where: { userId: ids.flow, name: { in: ['Farine', 'farine'] } },
        }),
      ).toBe(1);
      const after = await counts('flow');
      expect(after.ingredients).toBe(before.ingredients + toCreate.length);
      expect(after.recipes).toBe(before.recipes + 1);

      const read = await request(server)
        .get(`/recipes/${created.id}`)
        .set(authHeaders('flow'))
        .expect(200);
      const recipe = body<ConfirmResponse>(read);
      expect(recipe.steps).toHaveLength(draft.steps.length);
      expect(recipe.recipeIngredients).toHaveLength(draft.ingredients.length);
    });
  });
});
