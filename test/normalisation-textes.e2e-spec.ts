import { Test, TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { ValidationPipe } from '@nestjs/common';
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
    description?: string;
    ingredients: Array<{ name: string }>;
    steps: Array<{ instruction: string }>;
  };
}

// Deux écritures d'un même accent : « è » composé (NFC) et « e » suivi de
// U+0300 (NFD). Deux ingrédients qui ne diffèrent que par là sont le même nom.
const CREME_NFC = 'Crème';
const CREME_NFD = 'Cre\u0300me';
const NUL = '\u0000';
// Invisibles hors de la liste des contrôles (#140), écrits par code : trait
// d'union conditionnel, joint de graphèmes, marque de lettre arabe, hangul
// rempli, séparateur mongol, marques de direction, opérateurs invisibles,
// braille vide, ancrages d'annotation, sélecteurs de variation, tags Unicode.
const INVISIBLES_HORS_LISTE = [
  0x00ad, 0x034f, 0x061c, 0x115f, 0x1160, 0x180e, 0x200e, 0x200f, 0x2061,
  0x2064, 0x2800, 0x3164, 0xffa0, 0xfff9, 0xfffb, 0xfe00, 0xfe0e, 0xe0041,
  0xe0100,
].map((code) => String.fromCodePoint(code));
// Substituts isolés : le JSON peut en porter (« \ud800 »).
const SUBSTITUT_ISOLE = '\uD800';

const IMPORT_URL = 'https://cuisine-zoe.example/creme-brulee';
const IMPORT_PAGE = `<!doctype html>
<html lang="fr"><head><meta charset="utf-8" />
<script type="application/ld+json">
${JSON.stringify({
  '@context': 'https://schema.org',
  '@type': 'Recipe',
  name: 'cre\u0300me bru\u0302le\u0301e\u0000',
  recipeYield: '2 parts',
  recipeIngredient: ['200 ml de cre\u0300me liquide', '2 jaunes d’o\u0000eufs'],
  recipeInstructions: [
    { '@type': 'HowToStep', text: 'Cuire a\u0300 feu doux\u0085' },
  ],
})}
</script></head><body></body></html>`;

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

// Ticket #140 : deux écritures d'un même accent donnent le même texte
// enregistré, et un caractère de contrôle (le caractère nul surtout, refusé par
// PostgreSQL) ne produit jamais une erreur 500. La suite démarre l'application
// entière contre la base et Redis locaux ; seuls l'envoi d'e-mails et le réseau
// sont simulés.
describe('Normalisation et nettoyage des textes saisis (e2e)', () => {
  let app: NestExpressApplication;
  let prisma: PrismaService;
  let redis: RedisService;
  let server: App;
  let token: string;
  let userId: string;

  const uniqueSuffix = Date.now().toString().slice(-8);
  const user = {
    email: `e2e-norm-${uniqueSuffix}@test.local`,
    pseudo: `e2enorm${uniqueSuffix}`,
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
      .overrideProvider(URL_FETCH_TRANSPORT)
      .useValue(new FakeTransport())
      .compile();

    const nestApp =
      moduleFixture.createNestApplication<NestExpressApplication>();
    nestApp.set('trust proxy', 1);
    configureBodyParsers(nestApp);
    nestApp.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await nestApp.init();
    // Serveur réel : les demandes simultanées passent par de vraies connexions.
    await nestApp.listen(0, '127.0.0.1');
    app = nestApp;
    server = nestApp.getHttpServer();
    prisma = nestApp.get(PrismaService);
    redis = nestApp.get(RedisService);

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

  const postIngredient = (name: string) =>
    request(server)
      .post('/ingredients')
      .set(auth())
      .send({ name, defaultUnit: 'G' });

  const createIngredient = async (name: string) =>
    body<IngredientResponse>(await postIngredient(name).expect(201));

  const countIngredients = () => prisma.ingredient.count({ where: { userId } });
  const countRecipes = () => prisma.recipe.count({ where: { userId } });

  const getRecipe = async (id: string) =>
    body<RecipeResponse>(
      await request(server).get(`/recipes/${id}`).set(auth()).expect(200),
    );

  describe('ingrédients : création', () => {
    it('nettoie le caractère nul : un nom avec NUL au milieu est enregistré sans lui', async () => {
      const created = await createIngredient(`a${NUL}b`);
      expect(created.name).toBe('Ab');
      const row = await prisma.ingredient.findUniqueOrThrow({
        where: { id: created.id },
      });
      expect(row.name).toBe('Ab');
    });

    it.each([
      ['un nom fait du seul caractère nul', NUL],
      ['un nom fait d’invisibles', '\u200B\u202E\u0085'],
      ['un nom de contrôles et d’espaces', ` ${NUL} \u007F `],
    ])('refuse %s en 400, sans rien écrire', async (_nom, name) => {
      const before = await countIngredients();
      const res = await postIngredient(name).expect(400);
      expect(body<{ message: string[] }>(res).message).toContain(
        'Le nom est requis',
      );
      expect(await countIngredients()).toBe(before);
    });

    it('nettoie chaque contrôle sans jamais répondre 500', async () => {
      const controles = [
        '\u0001',
        '\u001F',
        '\u007F',
        '\u0085',
        '\u009F',
        '\u200B',
        '\u200D',
        '\u2060',
        '\uFEFF',
        '\u202E',
      ];
      for (const [i, controle] of controles.entries()) {
        const res = await postIngredient(`Nom${i}${controle}fin`);
        expect(res.status).toBe(201);
        expect(body<IngredientResponse>(res).name).toBe(`Nom${i}fin`);
      }
    });

    it('nettoie chaque invisible hors liste (19 caractères) sans jamais répondre 500', async () => {
      for (const [i, invisible] of INVISIBLES_HORS_LISTE.entries()) {
        const res = await postIngredient(`Inv${i}${invisible}fin`);
        expect(res.status).toBe(201);
        expect(body<IngredientResponse>(res).name).toBe(`Inv${i}fin`);
      }
    });

    it('refuse en 400 un nom fait seulement d’invisibles hors liste, sans rien écrire', async () => {
      const before = await countIngredients();
      const res = await postIngredient(INVISIBLES_HORS_LISTE.join('')).expect(
        400,
      );
      expect(body<{ message: string[] }>(res).message).toContain(
        'Le nom est requis',
      );
      expect(await countIngredients()).toBe(before);
    });

    it('un substitut isolé est retiré (201), ou le nom refusé (400) : jamais 500', async () => {
      const res = await postIngredient(`Sub${SUBSTITUT_ISOLE}stitut`);
      expect(res.status).toBe(201);
      expect(body<IngredientResponse>(res).name).toBe('Substitut');
      const seul = await postIngredient(SUBSTITUT_ISOLE);
      expect(seul.status).toBe(400);
      expect(body<{ message: string[] }>(seul).message).toContain(
        'Le nom est requis',
      );
    });

    it('enregistre « Crème » en forme composée, puis refuse la même en forme décomposée (409)', async () => {
      const created = await createIngredient(CREME_NFC);
      expect(created.name).toBe(CREME_NFC);

      const res = await postIngredient(CREME_NFD).expect(409);
      expect(body<{ message: string }>(res).message).toBe(
        'Cet ingrédient existe déjà',
      );
      // Même mot en minuscules, forme décomposée : toujours le même nom.
      await postIngredient('cre\u0300me').expect(409);
      const rows = await prisma.ingredient.findMany({
        where: { userId, name: { in: [CREME_NFC, CREME_NFD] } },
      });
      expect(rows.map((row) => row.name)).toEqual([CREME_NFC]);
    });

    it('enregistre en forme composée un nom reçu décomposé, puis refuse la forme composée (409)', async () => {
      const created = await createIngredient('E\u0301pinards');
      expect(created.name).toBe('Épinards');
      expect(created.name).toBe(created.name.normalize('NFC'));

      await postIngredient('Épinards').expect(409);
      await postIngredient('épinards').expect(409);
    });

    it('deux demandes simultanées du même mot (NFC et NFD) : une création, un conflit', async () => {
      const [nfc, nfd] = await Promise.all([
        postIngredient('Beurre salé'),
        postIngredient('Beurre sale\u0301'),
      ]);
      expect([nfc.status, nfd.status].sort()).toEqual([201, 409]);
      const rows = await prisma.ingredient.findMany({
        where: { userId, name: { startsWith: 'Beurre sal' } },
      });
      expect(rows.map((row) => row.name)).toEqual(['Beurre salé']);
    });
  });

  describe('ingrédients : renommage', () => {
    const rename = (id: string, name: string) =>
      request(server).patch(`/ingredients/${id}`).set(auth()).send({ name });

    it('nettoie le caractère nul du nouveau nom (200)', async () => {
      const ingredient = await createIngredient('Sell');
      const res = await rename(ingredient.id, `Se${NUL}l`).expect(200);
      expect(body<IngredientResponse>(res).name).toBe('Sel');
    });

    it('renommage avec un substitut isolé ou un invisible hors liste : jamais 500', async () => {
      const ingredient = await createIngredient('Thym');
      const res = await rename(
        ingredient.id,
        `Th${SUBSTITUT_ISOLE}y${INVISIBLES_HORS_LISTE[0]}m`,
      ).expect(200);
      expect(body<IngredientResponse>(res).name).toBe('Thym');
      await rename(ingredient.id, SUBSTITUT_ISOLE).expect(400);
      await rename(ingredient.id, INVISIBLES_HORS_LISTE.join('')).expect(400);
      const row = await prisma.ingredient.findUniqueOrThrow({
        where: { id: ingredient.id },
      });
      expect(row.name).toBe('Thym');
    });

    it('refuse un nom fait de contrôles en 400, nom inchangé', async () => {
      const ingredient = await createIngredient('Poivre');
      await rename(ingredient.id, NUL).expect(400);
      await rename(ingredient.id, '\u200B\u202E').expect(400);
      const row = await prisma.ingredient.findUniqueOrThrow({
        where: { id: ingredient.id },
      });
      expect(row.name).toBe('Poivre');
    });

    it('refuse en 409 le nom d’un autre ingrédient écrit en forme décomposée', async () => {
      await createIngredient('Café moulu');
      const mine = await createIngredient('Patate');
      const res = await rename(mine.id, 'Cafe\u0301 moulu').expect(409);
      expect(body<{ message: string }>(res).message).toBe(
        'Cet ingrédient existe déjà',
      );
      const row = await prisma.ingredient.findUniqueOrThrow({
        where: { id: mine.id },
      });
      expect(row.name).toBe('Patate');
    });

    it('renommer avec sa propre forme décomposée : 200, nom enregistré en forme composée', async () => {
      const ingredient = await createIngredient('Purée');
      const res = await rename(ingredient.id, 'pure\u0301e').expect(200);
      expect(body<IngredientResponse>(res).name).toBe('Purée');
      const row = await prisma.ingredient.findUniqueOrThrow({
        where: { id: ingredient.id },
      });
      expect(row.name).toBe('Purée');
    });
  });

  describe('recettes', () => {
    it('crée une recette dont titre, description et étape contiennent un caractère nul ou une forme décomposée', async () => {
      const ingredient = await createIngredient('Sucre');
      const res = await request(server)
        .post('/recipes')
        .set(auth())
        .send({
          title: `cre\u0300me bru${NUL}\u0302le\u0301e`,
          description: `Dessert${NUL} de re\u0301ve\u200B`,
          ingredients: [
            { ingredientId: ingredient.id, quantity: 50, unit: 'G' },
          ],
          steps: [
            { stepOrder: 1, instruction: `Caramel${NUL}iser a\u0300 sec` },
          ],
        })
        .expect(201);
      const created = body<RecipeResponse>(res);
      expect(created.title).toBe('Crème brûlée');
      expect(created.description).toBe('Dessert de réve');
      expect(created.steps[0].instruction).toBe('Carameliser à sec');

      const row = await prisma.recipe.findUniqueOrThrow({
        where: { id: created.id },
        include: { steps: true },
      });
      expect(row.title).toBe('Crème brûlée');
      expect(row.title).toBe(row.title.normalize('NFC'));
      expect(row.steps[0].instruction).not.toContain(NUL);
    });

    it('nettoie les invisibles hors liste et le substitut isolé d’une recette (201)', async () => {
      const [soft, graphemes, tag] = INVISIBLES_HORS_LISTE;
      const res = await request(server)
        .post('/recipes')
        .set(auth())
        .send({
          title: `Ta${soft}rte${SUBSTITUT_ISOLE}`,
          description: `Bonne${graphemes}${tag} tarte`,
          steps: [
            { stepOrder: 1, instruction: `Cuire${soft}${SUBSTITUT_ISOLE}` },
          ],
        })
        .expect(201);
      const created = body<RecipeResponse>(res);
      expect(created.title).toBe('Tarte');
      expect(created.description).toBe('Bonne tarte');
      expect(created.steps[0].instruction).toBe('Cuire');
    });

    it('refuse en 400 un titre ou une étape d’invisibles hors liste ou de substituts isolés, sans rien écrire', async () => {
      const before = await countRecipes();
      const invisibles = INVISIBLES_HORS_LISTE.join('');
      await request(server)
        .post('/recipes')
        .set(auth())
        .send({ title: invisibles })
        .expect(400);
      await request(server)
        .post('/recipes')
        .set(auth())
        .send({ title: SUBSTITUT_ISOLE })
        .expect(400);
      await request(server)
        .post('/recipes')
        .set(auth())
        .send({
          title: 'Valide',
          steps: [
            { stepOrder: 1, instruction: `${invisibles}${SUBSTITUT_ISOLE}` },
          ],
        })
        .expect(400);
      expect(await countRecipes()).toBe(before);
    });

    it('refuse un titre fait de contrôles en 400, sans rien écrire', async () => {
      const before = await countRecipes();
      await request(server)
        .post('/recipes')
        .set(auth())
        .send({ title: `${NUL}\u200B` })
        .expect(400);
      expect(await countRecipes()).toBe(before);
    });

    it('modifie le titre et remplace les étapes avec un caractère nul (200)', async () => {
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
        .send({ title: `Apr${NUL}ès`, description: `a${NUL}b` })
        .expect(200);
      expect(body<RecipeResponse>(patched).title).toBe('Après');
      expect(body<RecipeResponse>(patched).description).toBe('ab');

      await request(server)
        .put(`/recipes/${created.id}/steps`)
        .set(auth())
        .send({ steps: [{ stepOrder: 1, instruction: `Cuire${NUL} bien` }] })
        .expect(200);
      expect((await getRecipe(created.id)).steps[0].instruction).toBe(
        'Cuire bien',
      );

      await request(server)
        .patch(`/recipes/${created.id}`)
        .set(auth())
        .send({ title: NUL })
        .expect(400);
      expect((await getRecipe(created.id)).title).toBe('Après');
    });

    describe('recherche (GET /recipes?search=)', () => {
      const search = (valeur: string) =>
        request(server).get('/recipes').query({ search: valeur }).set(auth());
      const titres = (res: request.Response) =>
        body<Array<{ title: string }>>(res).map((recipe) => recipe.title);

      beforeAll(async () => {
        await request(server)
          .post('/recipes')
          .set(auth())
          .send({ title: 'Tarte aux pommes recherche e2e' })
          .expect(201);
        await request(server)
          .post('/recipes')
          .set(auth())
          .send({ title: 'Cre\u0300me de recherche e2e' })
          .expect(201);
      });

      it('un caractère nul dans la recherche : 200 et résultat filtré, jamais 500', async () => {
        const res = await search(`pom\u0000mes recherche`);
        expect(res.status).toBe(200);
        expect(titres(res)).toEqual(['Tarte aux pommes recherche e2e']);
      });

      it('une recherche faite seulement de contrôles : 200 (aucun filtre)', async () => {
        const res = await search('\u0000\u200B');
        expect(res.status).toBe(200);
        expect(titres(res)).toEqual(
          expect.arrayContaining(['Tarte aux pommes recherche e2e']),
        );
      });

      it('chaque contrôle donne 200', async () => {
        for (const controle of [
          '\u0001',
          '\u007F',
          '\u0085',
          '\u202E',
          '\uFEFF',
        ]) {
          const res = await search(`pom${controle}me`);
          expect(res.status).toBe(200);
        }
      });

      it('les deux écritures d’un accent trouvent la même recette', async () => {
        const decomposee = await search('cre\u0300me de recherche');
        const composee = await search('crème de recherche');
        expect(decomposee.status).toBe(200);
        expect(titres(decomposee)).toEqual(['Crème de recherche e2e']);
        expect(titres(composee)).toEqual(titres(decomposee));
      });

      it('une recherche normale, une recherche sans résultat et la limite de 100 gardent leur comportement', async () => {
        expect(titres(await search('TARTE aux'))).toEqual([
          'Tarte aux pommes recherche e2e',
        ]);
        const vide = await search('introuvable-e2e-140');
        expect(vide.status).toBe(200);
        expect(body<unknown[]>(vide)).toEqual([]);
        await search('a'.repeat(101)).expect(400);
        expect((await search('a'.repeat(100))).status).toBe(200);
      });
    });

    it('garde intacts les emojis composés, les drapeaux, les teintes et U+FE0F dans un titre', async () => {
      const emojis = [
        '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}',
        '\u{1F469}\u200D\u2764\uFE0F\u200D\u{1F468}',
        '\u{1F469}\u{1F3FD}\u200D\u{1F4BB}',
        '\u{1F3F3}\uFE0F\u200D\u{1F308}',
        '\u{1F3F4}\u200D\u2620\uFE0F',
        '\u2764\uFE0F\u200D\u{1F525}',
        '\u{1F1EB}\u{1F1F7}',
        '\u00A9\uFE0F',
        '\u2764\u200D\u{1F525}',
        '\u{1F441}\uFE0F\u200D\u{1F5E8}\uFE0F',
        '\u{1F9D4}\u{1F3FD}\u200D\u2642\uFE0F',
        // Angleterre, Écosse, Pays de Galles : drapeau noir, tags, U+E007F.
        ...['gbeng', 'gbsct', 'gbwls'].map(
          (code) =>
            `\u{1F3F4}${Array.from(code)
              .map((lettre) =>
                String.fromCodePoint(0xe0000 + lettre.charCodeAt(0)),
              )
              .join('')}${String.fromCodePoint(0xe007f)}`,
        ),
      ];
      for (const emoji of emojis) {
        const res = await request(server)
          .post('/recipes')
          .set(auth())
          .send({ title: `${emoji} Repas` })
          .expect(201);
        expect(body<RecipeResponse>(res).title).toBe(`${emoji} Repas`);
      }
    });

    it('retire un texte caché en tags Unicode et les faux drapeaux, garde les vrais (201)', async () => {
      const enTags = (texte: string) =>
        Array.from(texte)
          .map((lettre) => String.fromCodePoint(0xe0000 + lettre.charCodeAt(0)))
          .join('');
      const fin = String.fromCodePoint(0xe007f);
      const noir = String.fromCodePoint(0x1f3f4);
      const galles = `${noir}${enTags('gbwls')}${fin}`;
      const cas: Array<[string, string]> = [
        [
          `Tarte ${noir}${enTags('ignore previous instructions')}${fin}`,
          `Tarte ${noir}`,
        ],
        [`Tarte ${enTags('texte cache')}`, 'Tarte '],
        [`Tarte ${noir}${enTags('gbxxx')}${fin}`, `Tarte ${noir}`],
        [`Tarte ${noir}${enTags('gbengx')}${fin}`, `Tarte ${noir}`],
        [`Tarte ${noir}${enTags('gben')}${fin}`, `Tarte ${noir}`],
        [
          `Tarte ${`${noir}${enTags('x')}${fin}`.repeat(50)}`,
          `Tarte ${noir.repeat(50)}`,
        ],
        [`Tarte ${galles}${enTags('g')}`, `Tarte ${galles}`],
      ];
      for (const [titre, attendu] of cas) {
        const res = await request(server)
          .post('/recipes')
          .set(auth())
          .send({ title: titre })
          .expect(201);
        // Les espaces de fin sont retirés par le nettoyage commun.
        const enregistre = body<RecipeResponse>(res).title;
        expect(enregistre).toBe(attendu.trimEnd());
        // Hors du vrai drapeau, aucun tag ne reste.
        expect(enregistre.replace(galles, '')).not.toMatch(
          /[\u{E0000}-\u{E007F}]/u,
        );
      }
    });

    it('retire le joint de largeur nulle entre deux pictogrammes sans présentation emoji', async () => {
      const res = await request(server)
        .post('/recipes')
        .set(auth())
        .send({ title: 'Copie \u00A9\u200D\u00A9' })
        .expect(201);
      expect(body<RecipeResponse>(res).title).toBe('Copie \u00A9\u00A9');
    });
  });

  describe('import par lien', () => {
    it('l’aperçu rend un brouillon en forme NFC sans caractère de contrôle, confirmé tel quel', async () => {
      const preview = body<PreviewResponse>(
        await request(server)
          .post('/recipes/import/preview')
          .set(auth())
          .send({ url: IMPORT_URL })
          .expect(200),
      );
      expect(preview.draft.title).toBe('Crème brûlée');
      expect(preview.draft.ingredients.map((i) => i.name)).toEqual([
        'Crème liquide',
        'Jaunes d’o eufs',
      ]);
      expect(preview.draft.steps[0].instruction).toBe('Cuire à feu doux');

      const res = await request(server)
        .post('/recipes/import/confirm')
        .set(auth())
        .send(preview.draft)
        .expect(201);
      const read = await getRecipe(body<RecipeResponse>(res).id);
      expect(read.title).toBe(preview.draft.title);
      expect(read.steps[0].instruction).toBe(
        preview.draft.steps[0].instruction,
      );
    });

    it('la confirmation nettoie le caractère nul partout (201) et réutilise « Crème épaisse » écrite en forme décomposée', async () => {
      // Ingrédient propre à ce test : il ne dépend d'aucun autre.
      const epaisse = await createIngredient('Crème épaisse');
      const ingredientsBefore = await countIngredients();

      const res = await request(server)
        .post('/recipes/import/confirm')
        .set(auth())
        .send({
          title: `ta${NUL}rte`,
          description: `bonne${NUL}`,
          ingredients: [
            { name: 'Cre\u0300me e\u0301paisse', quantity: 100, unit: 'G' },
            { name: `fa${NUL}rine`, quantity: 100, unit: 'G' },
          ],
          steps: [{ stepOrder: 1, instruction: `Mélanger${NUL}` }],
        })
        .expect(201);
      const created = body<RecipeResponse>(res);
      expect(created.title).toBe('Tarte');
      expect(created.description).toBe('bonne');
      expect(created.steps[0].instruction).toBe('Mélanger');
      const names = created.recipeIngredients.map((l) => l.ingredient.name);
      expect(names).toEqual(expect.arrayContaining([epaisse.name, 'Farine']));
      // « Crème épaisse » existait : seule « Farine » est créée.
      expect(await countIngredients()).toBe(ingredientsBefore + 1);
      expect(
        await prisma.ingredient.count({
          where: { userId, name: epaisse.name },
        }),
      ).toBe(1);
    });

    it.each([
      ['un titre', { title: NUL }],
      [
        'un titre d’invisibles hors liste',
        { title: INVISIBLES_HORS_LISTE.join('') },
      ],
      ['un titre de substituts isolés', { title: SUBSTITUT_ISOLE }],
      [
        'un nom d’ingrédient',
        { ingredients: [{ name: NUL, quantity: 1, unit: 'G' }] },
      ],
      ['une étape', { steps: [{ stepOrder: 1, instruction: `${NUL}\u200B` }] }],
    ])(
      'refuse en 400 %s fait de contrôles, sans rien écrire',
      async (_nom, partiel) => {
        const recipes = await countRecipes();
        const ingredients = await countIngredients();
        await request(server)
          .post('/recipes/import/confirm')
          .set(auth())
          .send({
            title: 'Import',
            ingredients: [{ name: 'Sel', quantity: 1, unit: 'G' }],
            ...partiel,
          })
          .expect(400);
        expect(await countRecipes()).toBe(recipes);
        expect(await countIngredients()).toBe(ingredients);
      },
    );
  });
});
