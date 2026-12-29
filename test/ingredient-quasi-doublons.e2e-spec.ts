import { Test, TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
import { configureBodyParsers } from '../src/common/body-parsers';
import { PrismaService } from '../src/prisma/services/prisma.service';
import { normalizeIngredientName } from '../src/recipe-import/parsers/catalog-matcher';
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
interface IngredientResponse {
  id: string;
  name: string;
}
interface ConfirmResponse {
  id: string;
  recipeIngredients: { ingredientId: string }[];
  createdIngredients: { id: string; name: string }[];
}

const ALREADY_EXISTS = 'Cet ingrédient existe déjà';
// Écrits par leurs points de code : l'accent et la ligature sont ceux qu'un
// utilisateur saisit, quel que soit l'encodage de ce fichier.
const OE = 'Œuf'; // « Œuf »
const OE_LOWER = 'œufs'; // « œufs »
const CREME_ACCENT = 'Crème';
const CREME_DECOMPOSED = 'Cre\u0300me';

// Quasi-doublons d'ingrédients (#145) : « Oeuf » et « Œuf », « Creme » et
// « Crème », « Tomate » et « Tomates » désignent le même ingrédient. La règle
// vient de l'index unique de la base (migration 20261228120000) : ces tests
// échouent si la migration n'est pas jouée.
describe('Quasi-doublons d’ingrédients (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let server: App;

  const uniqueSuffix = Date.now().toString().slice(-8);
  const makeUser = (label: string) => ({
    email: `e2e-quasi-${label}-${uniqueSuffix}@test.local`,
    pseudo: `e2eqd${label}${uniqueSuffix}`,
    password: 'motdepasse123',
  });
  const user1 = makeUser('a');
  const user2 = makeUser('b');
  const tokens: Record<string, string> = {};
  const ids: Record<string, string> = {};

  // Le limiteur global tolère 30 requêtes par minute et par IP : chaque requête
  // porte une IP source distincte pour que cette suite ne le déclenche pas.
  const nextIp = ipSource('ingredient-quasi-doublons');
  const as = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'X-Forwarded-For': nextIp(),
  });

  async function register(user: ReturnType<typeof makeUser>) {
    await request(server)
      .post('/auth/register')
      .set('X-Forwarded-For', nextIp())
      .send(user)
      .expect(201);
    const row = await prisma.user.update({
      where: { email: user.email },
      data: { emailVerified: true },
    });
    const login = await request(server)
      .post('/auth/login')
      .set('X-Forwarded-For', nextIp())
      .send(user);
    return { id: row.id, token: body<AuthResponse>(login).access_token };
  }

  const create = (token: string, name: string) =>
    request(server)
      .post('/ingredients')
      .set(as(token))
      .send({ name, defaultUnit: 'G' });

  const createOk = async (token: string, name: string) => {
    const res = await create(token, name).expect(201);
    return body<IngredientResponse>(res);
  };

  const rename = (token: string, id: string, name: string) =>
    request(server).patch(`/ingredients/${id}`).set(as(token)).send({ name });

  const confirm = (
    token: string,
    ingredients: Array<Record<string, unknown>>,
  ) =>
    request(server)
      .post('/recipes/import/confirm')
      .set(as(token))
      .send({ title: 'Recette quasi-doublons e2e', ingredients });

  const namesOf = async (userId: string) =>
    (
      await prisma.ingredient.findMany({
        where: { userId },
        orderBy: { name: 'asc' },
      })
    ).map((item) => item.name);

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
    configureBodyParsers(nestApp);
    app = nestApp;
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    // Serveur réellement à l'écoute : les requêtes simultanées de cette suite
    // partent sur de vraies connexions, pas sur un serveur éphémère par appel.
    await nestApp.listen(0, '127.0.0.1');
    server = app.getHttpServer();
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);

    for (const [key, user] of [
      ['user1', user1],
      ['user2', user2],
    ] as const) {
      const session = await register(user);
      tokens[key] = session.token;
      ids[key] = session.id;
    }
  });

  afterAll(async () => {
    for (const id of Object.values(ids)) {
      await redis.deleteByPrefix(`recipes:${id}:`);
    }
    // Les recettes et les ingrédients partent en cascade avec l'utilisateur.
    await prisma.user.deleteMany({
      where: { email: { in: [user1.email, user2.email] } },
    });
    await app.close();
  });

  describe('création', () => {
    it('refuse « Œuf » quand « Oeuf » existe (409), sans rien écrire', async () => {
      await createOk(tokens.user1, 'Oeuf');

      for (const name of [OE, OE_LOWER, 'OEUFS', 'oeuf']) {
        const res = await create(tokens.user1, name).expect(409);
        expect(body<ErrorResponse>(res).message).toBe(ALREADY_EXISTS);
      }

      const stored = (await namesOf(ids.user1)).filter(
        (name) => normalizeIngredientName(name) === 'oeuf',
      );
      expect(stored).toEqual(['Oeuf']);
    });

    it('refuse « Tomates » quand « Tomate » existe, et l’inverse (409)', async () => {
      await createOk(tokens.user1, 'Tomate');
      const plural = await create(tokens.user1, 'Tomates').expect(409);
      expect(body<ErrorResponse>(plural).message).toBe(ALREADY_EXISTS);

      await createOk(tokens.user1, 'Carottes');
      await create(tokens.user1, 'Carotte').expect(409);
    });

    it('refuse « Crème » (composé ou décomposé) quand « Creme » existe (409)', async () => {
      await createOk(tokens.user1, 'Creme');

      for (const name of [CREME_ACCENT, CREME_DECOMPOSED, 'CRÈME']) {
        const res = await create(tokens.user1, name).expect(409);
        expect(body<ErrorResponse>(res).message).toBe(ALREADY_EXISTS);
      }
    });

    it('accepte un nom qui n’en est que le début (« Pomme » et « Pomme de terre »)', async () => {
      await createOk(tokens.user1, 'Pomme');
      await createOk(tokens.user1, 'Pomme de terre');
    });

    it('autorise « Oeuf » et « Œuf » chez deux utilisateurs différents', async () => {
      const mine = await createOk(tokens.user1, 'Oeuf cocotte');
      const theirs = await createOk(tokens.user2, 'Œuf cocotte');

      expect(mine.id).not.toBe(theirs.id);
      // Le premier utilisateur n'a toujours qu'un seul de ces ingrédients.
      expect(
        (await namesOf(ids.user1)).filter((name) =>
          normalizeIngredientName(name).startsWith('oeuf cocotte'),
        ),
      ).toEqual(['Oeuf cocotte']);
      // Le second, lui, reste soumis à la règle.
      await create(tokens.user2, 'oeufs cocotte').expect(409);
    });

    it('la base refuse elle-même un quasi-doublon (P2002), sans passer par l’API', async () => {
      await prisma.ingredient.create({
        data: { userId: ids.user1, name: 'Beurre salé', defaultUnit: 'G' },
      });

      await expect(
        prisma.ingredient.create({
          data: { userId: ids.user1, name: 'Beurre sales', defaultUnit: 'G' },
        }),
      ).rejects.toMatchObject({ code: 'P2002' });
    });
  });

  describe('renommage', () => {
    it('refuse de renommer « Riz » en « Tomates » alors que « Tomate » existe (409)', async () => {
      await createOk(tokens.user2, 'Tomate');
      const rice = await createOk(tokens.user2, 'Riz');

      const res = await rename(tokens.user2, rice.id, 'Tomates').expect(409);
      expect(body<ErrorResponse>(res).message).toBe(ALREADY_EXISTS);

      const stored = await prisma.ingredient.findUniqueOrThrow({
        where: { id: rice.id },
      });
      expect(stored.name).toBe('Riz');
    });

    it('autorise « Creme » vers « Crème » sur le même ingrédient (200)', async () => {
      const item = await createOk(tokens.user2, 'Creme');

      const res = await rename(tokens.user2, item.id, CREME_ACCENT);
      expect(res.status).toBe(200);
      expect(body<IngredientResponse>(res)).toMatchObject({
        id: item.id,
        name: CREME_ACCENT,
      });
    });

    it('autorise le pluriel, la ligature et la casse sur la même ligne (200)', async () => {
      const item = await createOk(tokens.user2, 'Poireau');
      for (const name of ['Poireaux', 'POIREAU', 'poireaux']) {
        const res = await rename(tokens.user2, item.id, name);
        expect(res.status).toBe(200);
      }

      const egg = await createOk(tokens.user2, 'Oeuf de caille');
      const res = await rename(tokens.user2, egg.id, 'Œuf de caille');
      expect(res.status).toBe(200);
    });

    it('refuse un renommage en quasi-doublon pendant un changement d’unité (409, unité inchangée)', async () => {
      await createOk(tokens.user2, 'Farine');
      const item = await createOk(tokens.user2, 'Semoule');

      const res = await request(server)
        .patch(`/ingredients/${item.id}`)
        .set(as(tokens.user2))
        .send({ name: 'Farines', defaultUnit: 'KG' })
        .expect(409);
      expect(body<ErrorResponse>(res).message).toBe(ALREADY_EXISTS);

      const stored = await prisma.ingredient.findUniqueOrThrow({
        where: { id: item.id },
      });
      expect(stored).toMatchObject({ name: 'Semoule', defaultUnit: 'G' });
    });
  });

  describe('import de recette', () => {
    it('réutilise « Oeuf » quand le brouillon écrit « Œuf » : rien n’est créé', async () => {
      const mine = await createOk(tokens.user1, 'Oeuf frais');
      const before = await prisma.ingredient.count({
        where: { userId: ids.user1 },
      });

      const res = await confirm(tokens.user1, [
        { name: 'Œuf frais', quantity: 2, unit: 'G' },
      ]).expect(201);

      const data = body<ConfirmResponse>(res);
      expect(data.createdIngredients).toEqual([]);
      expect(data.recipeIngredients).toHaveLength(1);
      expect(data.recipeIngredients[0].ingredientId).toBe(mine.id);
      expect(
        await prisma.ingredient.count({ where: { userId: ids.user1 } }),
      ).toBe(before);
    });

    it('ne crée qu’un ingrédient pour deux écritures du même nom dans le brouillon', async () => {
      const res = await confirm(tokens.user2, [
        { name: 'Basilic', quantity: 1, unit: 'G' },
        { name: 'basilics', quantity: 2, unit: 'G' },
      ]).expect(201);

      const data = body<ConfirmResponse>(res);
      expect(data.createdIngredients).toHaveLength(1);
      expect(data.recipeIngredients).toHaveLength(1);
    });

    it('deux imports simultanés du même nouvel ingrédient (écritures différentes) : deux 201, un seul ingrédient', async () => {
      const results = await Promise.all([
        confirm(tokens.user1, [{ name: 'Gingembre', quantity: 1, unit: 'G' }]),
        confirm(tokens.user1, [{ name: 'gingembres', quantity: 2, unit: 'G' }]),
      ]);

      expect(results.map((res) => res.status)).toEqual([201, 201]);
      const rows = await prisma.ingredient.findMany({
        where: { userId: ids.user1, name: { startsWith: 'Gingembre' } },
      });
      expect(rows).toHaveLength(1);
      const lineIds = results.map(
        (res) => body<ConfirmResponse>(res).recipeIngredients[0].ingredientId,
      );
      expect(lineIds).toEqual([rows[0].id, rows[0].id]);
    });
  });

  describe('demandes simultanées', () => {
    it('six créations d’écritures différentes du même nom : un 201, cinq 409, aucun 500', async () => {
      const results = await Promise.all(
        ['Chou', 'Choux', 'CHOU', 'chous', 'Chou ', 'choux'].map((name) =>
          create(tokens.user1, name),
        ),
      );

      const statuses = results.map((res) => res.status).sort();
      expect(statuses).toEqual([201, 409, 409, 409, 409, 409]);
      for (const res of results.filter((r) => r.status === 409)) {
        expect(body<ErrorResponse>(res).message).toBe(ALREADY_EXISTS);
      }
      const rows = await prisma.ingredient.findMany({
        where: {
          userId: ids.user1,
          name: { startsWith: 'Chou', mode: 'insensitive' },
        },
      });
      expect(rows).toHaveLength(1);
    });

    it('deux renommages simultanés vers le même nom : un 200, un 409, aucun 500', async () => {
      const first = await createOk(tokens.user1, 'Navet');
      const second = await createOk(tokens.user1, 'Radis');

      const results = await Promise.all([
        rename(tokens.user1, first.id, 'Panais'),
        rename(tokens.user1, second.id, 'Panaix'),
      ]);

      expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    });
  });

  describe('journaux', () => {
    it('ne contiennent ni le nom normalisé ni le détail de l’index, pour une création, un renommage et un import', async () => {
      const writes: string[] = [];
      const record = (chunk: unknown) => {
        writes.push(
          typeof chunk === 'string'
            ? chunk
            : Buffer.from(chunk as Uint8Array).toString(),
        );
        return true;
      };
      const stdout = jest
        .spyOn(process.stdout, 'write')
        .mockImplementation(record);
      const stderr = jest
        .spyOn(process.stderr, 'write')
        .mockImplementation(record);
      const consoles = (['log', 'info', 'warn', 'error'] as const).map(
        (method) =>
          jest.spyOn(console, method).mockImplementation((...args) => {
            writes.push(args.map(String).join(' '));
          }),
      );

      try {
        const base = await createOk(tokens.user1, 'Mirabelle');
        const other = await createOk(tokens.user1, 'Quetsche');
        await create(tokens.user1, 'Mirabelles').expect(409);
        await rename(tokens.user1, other.id, 'Mirabelles').expect(409);
        await Promise.all([
          create(tokens.user1, 'Rhubarbe'),
          create(tokens.user1, 'Rhubarbes'),
        ]);
        expect(base.name).toBe('Mirabelle');
      } finally {
        stdout.mockRestore();
        stderr.mockRestore();
        consoles.forEach((spy) => spy.mockRestore());
      }

      const logged = writes.join('\n');
      for (const leak of [
        'ingredient_match_key',
        'match_key',
        'user_id',
        'mirabelle',
        'rhubarbe',
        'already exists',
      ]) {
        expect(logged.toLowerCase()).not.toContain(leak);
      }
    });
  });
});
