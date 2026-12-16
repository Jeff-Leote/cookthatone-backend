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
interface IngredientResponse {
  id: string;
  name: string;
}
interface RecipeResponse {
  id: string;
  title: string;
  description: string | null;
  steps: Array<{ stepOrder: number; instruction: string }>;
  recipeIngredients: Array<{ ingredient: { id: string; name: string } }>;
}
interface PreviewResponse {
  draft: {
    title: string;
    ingredients: Array<{ name: string }>;
    steps: Array<{ instruction: string }>;
  };
}

const IMPORT_URL = 'https://cuisine-zoe.example/mac-and-cheese';
const IMPORT_PAGE = `<!doctype html>
<html lang="fr"><head><meta charset="utf-8" />
<script type="application/ld+json">
{
  "@context": "https://schema.org",
  "@type": "Recipe",
  "name": "Mac & Cheese",
  "recipeYield": "2 parts",
  "recipeIngredient": ["200 g de Pain & beurre"],
  "recipeInstructions": [{ "@type": "HowToStep", "text": "Servir chaud & croustillant." }]
}
</script></head><body><h1>Mac &amp; Cheese</h1></body></html>`;

// Transport factice : aucun appel réseau, la page est écrite ci-dessus.
class FakeTransport implements UrlFetchTransport {
  request({ url }: TransportRequest): Promise<TransportResponse> {
    if (url.href !== IMPORT_URL) {
      return Promise.reject(new Error('hôte injoignable (simulé)'));
    }
    const bytes = Buffer.from(IMPORT_PAGE, 'utf8');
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

// Ticket #130 : le texte enregistré est du texte brut, sans entités HTML. La
// suite démarre l'application entière contre la base et Redis locaux ; seuls
// l'envoi d'e-mails et le réseau sont simulés.
describe('Texte libre sans entités HTML (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let redis: RedisService;
  let server: App;
  let token: string;
  let userId: string;

  const uniqueSuffix = Date.now().toString().slice(-8);
  const user = {
    email: `e2e-entites-${uniqueSuffix}@test.local`,
    pseudo: `e2eent${uniqueSuffix}`,
    password: 'motdepasse123',
  };

  // Limiteurs de débit : une IP source distincte par requête (`trust proxy`).
  let requestCount = 0;
  const nextIp = () => `10.4.${requestCount >> 8}.${requestCount++ & 255}`;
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
      .overrideProvider(URL_FETCH_TRANSPORT)
      .useValue(new FakeTransport())
      .compile();

    const nestApp =
      moduleFixture.createNestApplication<NestExpressApplication>();
    nestApp.set('trust proxy', 1);
    configureBodyParsers(nestApp);
    app = nestApp;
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
    await redis.deleteByPrefix(`import:quota:${userId}:`);
    await redis.deleteByPrefix(`recipes:${userId}:`);
    // Recettes et ingrédients partent en cascade avec l'utilisateur de test.
    await prisma.user.deleteMany({ where: { email: user.email } });
    await app.close();
  });

  const getRecipe = async (id: string) =>
    body<RecipeResponse>(
      await request(server).get(`/recipes/${id}`).set(auth()).expect(200),
    );

  describe('création et relecture', () => {
    it('renvoie et relit exactement « Pâtes & tomates », l’étape « Cuire 5 < 6 min & servir » et l’ingrédient « Mac & Cheese »', async () => {
      const ingredient = body<IngredientResponse>(
        await request(server)
          .post('/ingredients')
          .set(auth())
          .send({ name: 'Mac & Cheese', defaultUnit: 'G' })
          .expect(201),
      );
      expect(ingredient.name).toBe('Mac & Cheese');

      const created = body<RecipeResponse>(
        await request(server)
          .post('/recipes')
          .set(auth())
          .send({
            title: 'Pâtes & tomates',
            description: 'Rapide & bon, moins de 30 min > 10 min',
            ingredients: [
              { ingredientId: ingredient.id, quantity: 200, unit: 'G' },
            ],
            steps: [{ stepOrder: 1, instruction: 'Cuire 5 < 6 min & servir' }],
          })
          .expect(201),
      );
      expect(created.title).toBe('Pâtes & tomates');
      expect(created.description).toBe(
        'Rapide & bon, moins de 30 min > 10 min',
      );
      expect(created.steps[0].instruction).toBe('Cuire 5 < 6 min & servir');

      const read = await getRecipe(created.id);
      expect(read.title).toBe('Pâtes & tomates');
      expect(read.description).toBe('Rapide & bon, moins de 30 min > 10 min');
      expect(read.steps[0].instruction).toBe('Cuire 5 < 6 min & servir');
      expect(read.recipeIngredients[0].ingredient.name).toBe('Mac & Cheese');

      // Aucune entité en base.
      const row = await prisma.recipe.findUniqueOrThrow({
        where: { id: created.id },
        include: { steps: true },
      });
      const stored = `${row.title}${row.description}${row.steps[0].instruction}`;
      expect(stored).not.toMatch(/&(amp|lt|gt);/);
    });

    it('enregistre telle quelle une entité saisie littéralement (aller-retour exact)', async () => {
      const res = await request(server)
        .post('/recipes')
        .set(auth())
        .send({ title: 'Balise &lt;b&gt; et &amp; seul' })
        .expect(201);
      expect(body<RecipeResponse>(res).title).toBe(
        'Balise &lt;b&gt; et &amp; seul',
      );
    });

    it('retire toujours le balisage d’un titre', async () => {
      const res = await request(server)
        .post('/recipes')
        .set(auth())
        .send({ title: '<script>alert(1)</script>Soupe <b>& pain</b>' })
        .expect(201);
      expect(body<RecipeResponse>(res).title).toBe('Soupe & pain');
    });

    it('refuse un titre qui ne contient que du balisage (400)', async () => {
      await request(server)
        .post('/recipes')
        .set(auth())
        .send({ title: '<script>alert(1)</script>' })
        .expect(400);
    });
  });

  describe('modification', () => {
    it('garde exact un titre contenant « & » après PATCH', async () => {
      const created = body<RecipeResponse>(
        await request(server)
          .post('/recipes')
          .set(auth())
          .send({ title: 'Avant' })
          .expect(201),
      );
      const patched = await request(server)
        .patch(`/recipes/${created.id}`)
        .set(auth())
        .send({ title: 'Riz & haricots', description: '5 < 6 & 7 > 6' })
        .expect(200);
      expect(body<RecipeResponse>(patched).title).toBe('Riz & haricots');
      expect(body<RecipeResponse>(patched).description).toBe('5 < 6 & 7 > 6');

      const read = await getRecipe(created.id);
      expect(read.title).toBe('Riz & haricots');
      expect(read.description).toBe('5 < 6 & 7 > 6');
    });
  });

  describe('import par lien', () => {
    it('le brouillon de l’aperçu envoyé tel quel à la confirmation est enregistré « Mac & Cheese »', async () => {
      const preview = body<PreviewResponse>(
        await request(server)
          .post('/recipes/import/preview')
          .set(auth())
          .send({ url: IMPORT_URL })
          .expect(200),
      );
      expect(preview.draft.title).toBe('Mac & Cheese');
      expect(preview.draft.ingredients[0].name).toBe('Pain & beurre');
      expect(preview.draft.steps[0].instruction).toBe(
        'Servir chaud & croustillant.',
      );

      const res = await request(server)
        .post('/recipes/import/confirm')
        .set(auth())
        .send(preview.draft)
        .expect(201);
      const created = body<RecipeResponse>(res);
      expect(created.title).toBe(preview.draft.title);

      const read = await getRecipe(created.id);
      expect(read.title).toBe('Mac & Cheese');
      expect(read.recipeIngredients[0].ingredient.name).toBe('Pain & beurre');
      expect(read.steps[0].instruction).toBe('Servir chaud & croustillant.');
    });
  });
});
