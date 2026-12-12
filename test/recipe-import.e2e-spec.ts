import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Test, TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import { Unit } from '@prisma/client';
import request from 'supertest';
import type { App } from 'supertest/types';
import { AppModule } from '../src/app.module';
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
interface IngredientLine {
  ingredientId: string | null;
  quantity: number | null;
  unit: string;
  name: string;
  rawText: string;
  toCreate: boolean;
  unitMismatch: boolean;
}
interface PreviewResponse {
  draft: {
    title: string;
    description?: string;
    servings?: number;
    prepTimeMin?: number;
    cookTimeMin?: number;
    sourceUrl?: string;
    ingredients: IngredientLine[];
    steps: Array<{ stepOrder: number; instruction: string }>;
  };
  warnings: string[];
  quota: { limit: number; remaining: number };
}
interface ErrorResponse {
  message: string | string[];
  quota?: { limit: number; remaining: number };
}
interface RecipeResponse {
  id: string;
  title: string;
  sourceUrl: string | null;
}

const FIXTURES = join(__dirname, 'fixtures/recettes');
const fixture = (name: string) => readFileSync(join(FIXTURES, name), 'utf8');

const SIMPLE_URL = 'https://cuisine-zoe.example/gateau-yaourt';
const GRAPH_URL = 'https://carnet-albane.example/soupe';
const NO_JSON_LD_URL = 'https://blog-basile.example/tarte-poires';
const INVALID_BLOCK_URL = 'https://chili-leon.example/chili';
const SECTIONS_URL = 'https://saveurs-sud.example/lasagnes';
const FAILING_URL = 'https://panne.example/recette';
// Page servie seulement quand le test ouvre la barrière (plafond de requêtes simultanées).
const GATED_URL = 'https://lent.example/recette';
// Page de près de 2 Mo (taille maximale acceptée par le récupérateur) dont les
// instructions sont un enchevêtrement de balises : le pire cas pour l'assainissement.
const HOSTILE_URL = 'https://hostile.example/recette';
const HOSTILE_PAGE = (() => {
  const recipe = {
    '@type': 'Recipe',
    name: 'Page hostile',
    recipeIngredient: ['2 œufs', ...Array.from({ length: 10000 }, () => '<b>')],
    recipeInstructions: '<i>'.repeat(650000),
  };
  return `<html><script type="application/ld+json">${JSON.stringify(recipe)}</script></html>`;
})();

// Transport factice : aucun appel réseau, les pages viennent des fixtures.
class FakeTransport implements UrlFetchTransport {
  readonly requested: string[] = [];
  private readonly pages = new Map<string, string>([
    [SIMPLE_URL, fixture('recette-simple.html')],
    [GRAPH_URL, fixture('recette-wordpress-graph.html')],
    [NO_JSON_LD_URL, fixture('page-sans-json-ld.html')],
    [INVALID_BLOCK_URL, fixture('deux-blocs-un-invalide.html')],
    [SECTIONS_URL, fixture('type-tableau-sections.html')],
    [GATED_URL, fixture('recette-simple.html')],
    [HOSTILE_URL, HOSTILE_PAGE],
  ]);
  private gate: Promise<void> = Promise.resolve();
  private openGate: () => void = () => undefined;
  /** Nombre de requêtes de la page à barrière en attente. */
  waiting = 0;

  closeGate(): void {
    this.gate = new Promise<void>((resolve) => {
      this.openGate = resolve;
    });
    this.waiting = 0;
  }

  releaseGate(): void {
    this.openGate();
  }

  request({ url }: TransportRequest): Promise<TransportResponse> {
    this.requested.push(url.href);
    const html = this.pages.get(url.href);
    if (html === undefined) {
      return Promise.reject(new Error('hôte injoignable (simulé)'));
    }
    const bytes = Buffer.from(html, 'utf8');
    const respond = (): TransportResponse => ({
      statusCode: 200,
      headers: { 'content-type': 'text/html; charset=utf-8' },
      body: (async function* () {
        await Promise.resolve();
        yield bytes;
      })(),
      destroy: () => undefined,
    });
    if (url.href === GATED_URL) {
      this.waiting++;
      return this.gate.then(respond);
    }
    return Promise.resolve(respond());
  }
}

// Aperçu d'import d'une recette (B#87) : l'application est démarrée en entier
// contre la base et Redis locaux ; seuls l'envoi d'e-mails et le réseau sont simulés.
describe("Recettes : aperçu d'import par URL (e2e)", () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let server: App;
  const transport = new FakeTransport();

  const uniqueSuffix = Date.now().toString().slice(-8);
  const makeUser = (tag: string) => ({
    email: `e2e-import-${tag}-${uniqueSuffix}@test.local`,
    pseudo: `e2eimp${tag}${uniqueSuffix}`,
    password: 'motdepasse123',
  });
  const users = {
    main: makeUser('a'),
    other: makeUser('b'),
    quota: makeUser('q'),
  };
  const tokens: Record<keyof typeof users, string> = {
    main: '',
    other: '',
    quota: '',
  };
  const ids: Record<keyof typeof users, string> = {
    main: '',
    other: '',
    quota: '',
  };

  // Limiteurs de débit : une IP source distincte par requête (voir `trust proxy`).
  let requestCount = 0;
  const nextIp = () => `10.2.${requestCount >> 8}.${requestCount++ & 255}`;
  const authHeaders = (who: keyof typeof users) => ({
    Authorization: `Bearer ${tokens[who]}`,
    'X-Forwarded-For': nextIp(),
  });
  const preview = (who: keyof typeof users, url: unknown) =>
    request(server)
      .post('/recipes/import/preview')
      .set(authHeaders(who))
      .send({ url });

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
      .useValue(transport)
      .compile();

    const nestApp =
      moduleFixture.createNestApplication<NestExpressApplication>();
    nestApp.set('trust proxy', 1);
    app = nestApp;
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    server = app.getHttpServer();
    prisma = app.get(PrismaService);
    redis = app.get(RedisService);

    for (const key of Object.keys(users) as Array<keyof typeof users>) {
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

    // Catalogue de l'utilisateur principal : « Farine » et « Œufs » existent,
    // « Sel » n'existe que chez l'autre utilisateur.
    await prisma.ingredient.createMany({
      data: [
        { userId: ids.main, name: 'Farine', defaultUnit: Unit.G },
        { userId: ids.main, name: 'Œufs', defaultUnit: Unit.PIECE },
        { userId: ids.other, name: 'Sel', defaultUnit: Unit.G },
      ],
    });
  });

  afterAll(async () => {
    for (const id of Object.values(ids)) {
      await redis.deleteByPrefix(`import:quota:${id}:`);
    }
    // Recettes et ingrédients partent en cascade avec les utilisateurs de test.
    await prisma.user.deleteMany({
      where: { email: { in: Object.values(users).map((u) => u.email) } },
    });
    await app.close();
  });

  it('refuse un appel sans jeton (401)', async () => {
    await request(server)
      .post('/recipes/import/preview')
      .set('X-Forwarded-For', nextIp())
      .send({ url: SIMPLE_URL })
      .expect(401);
    expect(transport.requested).toEqual([]);
  });

  it.each([
    ['une adresse javascript:', 'javascript:alert(1)'],
    ['une adresse sans schéma', 'exemple.fr/recette'],
    ['des identifiants dans l’adresse', 'https://user:pass@exemple.fr'],
    ['une valeur vide', ''],
    ['un nombre', 42],
    ['un champ absent', undefined],
  ])(
    'refuse %s (400, message en français) sans rien télécharger',
    async (_l, url) => {
      const res = await preview('main', url).expect(400);

      expect(JSON.stringify(body<ErrorResponse>(res).message)).toContain(
        'doit être une URL http ou https valide',
      );
      expect(transport.requested).toEqual([]);
    },
  );

  it('refuse une adresse interne avec le vrai contrôle du récupérateur (400) sans appeler le transport', async () => {
    const res = await preview('main', 'http://127.0.0.1/recette').expect(400);

    expect(body<ErrorResponse>(res).message).toBe(
      "Cette adresse n'est pas autorisée",
    );
    expect(transport.requested).toEqual([]);
  });

  describe('succès et aucune écriture', () => {
    let result: PreviewResponse;
    let recipesBefore: number;
    let ingredientsBefore: number;

    beforeAll(async () => {
      recipesBefore = await prisma.recipe.count({
        where: { userId: ids.main },
      });
      ingredientsBefore = await prisma.ingredient.count({
        where: { userId: ids.main },
      });
      const res = await preview('main', SIMPLE_URL).expect(200);
      result = body<PreviewResponse>(res);
    });

    it('renvoie le brouillon dans le format de création de recette', () => {
      expect(result.draft).toMatchObject({
        title: 'Gâteau moelleux au yaourt',
        servings: 6,
        prepTimeMin: 15,
        cookTimeMin: 90,
        sourceUrl: SIMPLE_URL,
      });
      expect(result.draft.steps).toEqual([
        { stepOrder: 1, instruction: 'Préchauffer le four à 180 °C.' },
        {
          stepOrder: 2,
          instruction:
            'Mélanger la farine, les œufs et le lait dans un saladier.',
        },
        { stepOrder: 3, instruction: 'Enfourner et laisser cuire.' },
      ]);
      // Le refus de l'adresse interne, plus haut, a déjà compté une tentative.
      expect(result.quota).toEqual({ limit: 10, remaining: 8 });
      expect(result.warnings).toEqual([]);
    });

    it('rapproche les ingrédients connus et signale ceux à créer', () => {
      const byName = Object.fromEntries(
        result.draft.ingredients.map((line) => [line.name, line]),
      );
      expect(byName['Farine']).toMatchObject({
        toCreate: false,
        quantity: 200,
        unit: 'G',
      });
      expect(byName['Farine'].ingredientId).toEqual(expect.any(String));
      expect(byName['Œufs']).toMatchObject({ toCreate: false, quantity: 2 });
      expect(byName['Lait']).toMatchObject({
        toCreate: true,
        ingredientId: null,
        quantity: 1.5,
        unit: 'TASSE',
      });
    });

    it('ne rapproche pas un ingrédient d’un autre utilisateur', () => {
      const salt = result.draft.ingredients.find((l) => l.name === 'Sel');
      expect(salt).toMatchObject({ toCreate: true, ingredientId: null });
    });

    it('n’enregistre ni recette ni ingrédient', async () => {
      expect(await prisma.recipe.count({ where: { userId: ids.main } })).toBe(
        recipesBefore,
      );
      expect(
        await prisma.ingredient.count({ where: { userId: ids.main } }),
      ).toBe(ingredientsBefore);
    });

    it('rapproche « Sel » pour son propriétaire, et lui seul', async () => {
      const res = await preview('other', SIMPLE_URL).expect(200);
      const lines = body<PreviewResponse>(res).draft.ingredients;
      const byName = Object.fromEntries(lines.map((l) => [l.name, l]));
      expect(byName['Sel']).toMatchObject({ toCreate: false });
      expect(byName['Farine']).toMatchObject({
        toCreate: true,
        ingredientId: null,
      });
    });

    it('se laisse envoyer à POST /recipes après relecture (ingrédients connus)', async () => {
      const matched = result.draft.ingredients.filter((l) => !l.toCreate);
      const res = await request(server)
        .post('/recipes')
        .set(authHeaders('main'))
        .send({ ...result.draft, ingredients: matched })
        .expect(201);
      expect(body<RecipeResponse>(res)).toMatchObject({
        title: 'Gâteau moelleux au yaourt',
        sourceUrl: SIMPLE_URL,
      });
    });
  });

  describe('structures de pages', () => {
    it('lit un @graph WordPress : rendement en tableau, étapes en chaîne, avertissements', async () => {
      const res = await preview('main', GRAPH_URL).expect(200);
      const { draft, warnings } = body<PreviewResponse>(res);

      expect(draft).toMatchObject({
        title: 'Soupe de potimarron & châtaignes',
        servings: 4,
        prepTimeMin: 20,
        cookTimeMin: 45,
      });
      expect(draft.steps).toHaveLength(4);
      expect(warnings).toEqual(
        expect.arrayContaining([
          expect.stringContaining('Quantité absente ou illisible pour « Sel »'),
          expect.stringContaining('borne basse (2)'),
        ]),
      );
    });

    it('lit le second bloc quand le premier est un JSON invalide', async () => {
      const res = await preview('main', INVALID_BLOCK_URL).expect(200);
      expect(body<PreviewResponse>(res).draft.title).toBe('Chili végétarien');
    });

    it('lit un @type en tableau et des sections imbriquées', async () => {
      const res = await preview('main', SECTIONS_URL).expect(200);
      const { draft } = body<PreviewResponse>(res);
      expect(draft.title).toBe('Lasagnes de la maison');
      expect(draft.steps.map((s) => s.stepOrder)).toEqual([1, 2, 3, 4, 5]);
    });
  });

  describe('entrées hostiles', () => {
    it('analyse une page de près de 2 Mo hostile en un temps borné, brouillon borné et sans chevron', async () => {
      expect(HOSTILE_PAGE.length).toBeGreaterThan(1.9 * 1024 * 1024);
      expect(HOSTILE_PAGE.length).toBeLessThan(2 * 1024 * 1024);

      const start = Date.now();
      const res = await preview('main', HOSTILE_URL).expect(200);
      const duration = Date.now() - start;

      const { draft, warnings } = body<PreviewResponse>(res);
      expect(draft.ingredients).toHaveLength(1);
      expect(draft.ingredients[0].name).toBe('Œufs');
      expect(draft.steps.length).toBeLessThanOrEqual(100);
      expect(JSON.stringify(draft)).not.toMatch(/[<>]/);
      expect(warnings).toEqual(
        expect.arrayContaining([expect.stringContaining('300')]),
      );
      // Avant le plafonnement des entrées, ce cas gelait le serveur plus de 20 s.
      expect(duration).toBeLessThan(3000);
    });
  });

  describe('plafond de requêtes simultanées', () => {
    it('refuse la 4e demande simultanée en 503 avec Retry-After, sans compter le quota', async () => {
      transport.closeGate();
      const running = [1, 2, 3].map(() =>
        preview('other', GATED_URL).then((res) => res),
      );
      // Les trois imports sont bloqués sur la barrière : ils occupent les trois places.
      for (let i = 0; i < 200 && transport.waiting < 3; i++) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      expect(transport.waiting).toBe(3);

      const refused = await preview('other', SIMPLE_URL).expect(503);
      expect(refused.headers['retry-after']).toBe('2');
      expect(body<ErrorResponse>(refused).message).toBe(
        'Le service est occupé, réessaie dans un instant',
      );

      transport.releaseGate();
      const finished = await Promise.all(running);
      expect(finished.map((res) => res.status)).toEqual([200, 200, 200]);
      // Le refus « occupé » ne consomme pas le quota : 3 imports comptés, pas 4.
      const remaining = finished.map(
        (res) => body<PreviewResponse>(res).quota.remaining,
      );
      expect(Math.min(...remaining)).toBe(Math.max(...remaining) - 2);
    });
  });

  describe('erreurs', () => {
    it('répond 422 pour une page sans données de recette', async () => {
      const res = await preview('main', NO_JSON_LD_URL).expect(422);
      expect(body<ErrorResponse>(res).message).toBe(
        'Cette page ne contient pas de recette exploitable',
      );
    });

    it('répond 502 pour un site injoignable, sans détail interne', async () => {
      const res = await preview('main', FAILING_URL).expect(502);
      expect(JSON.stringify(res.body)).not.toContain('simulé');
      expect(body<ErrorResponse>(res).message).toBe(
        'Impossible de récupérer la page à cette adresse',
      );
    });
  });

  describe('quota de 10 imports par jour', () => {
    it('accepte 10 imports, refuse le 11e en 429 sans télécharger', async () => {
      const before = transport.requested.length;

      for (let i = 1; i <= 10; i++) {
        const res = await preview('quota', SIMPLE_URL).expect(200);
        expect(body<PreviewResponse>(res).quota).toEqual({
          limit: 10,
          remaining: 10 - i,
        });
      }
      expect(transport.requested.length - before).toBe(10);

      const refused = await preview('quota', SIMPLE_URL).expect(429);
      expect(body<ErrorResponse>(refused)).toMatchObject({
        message:
          'Tu as atteint la limite de 10 imports de recettes par jour. Réessaie demain.',
        quota: { limit: 10, remaining: 0 },
      });
      expect(transport.requested.length - before).toBe(10);
    });

    it('compte aussi un import en échec (le téléchargement est ce qui coûte)', async () => {
      const first = body<PreviewResponse>(
        await preview('other', SIMPLE_URL).expect(200),
      );
      await preview('other', FAILING_URL).expect(502);
      const second = body<PreviewResponse>(
        await preview('other', SIMPLE_URL).expect(200),
      );

      expect(second.quota.remaining).toBe(first.quota.remaining - 2);
    });
  });
});
