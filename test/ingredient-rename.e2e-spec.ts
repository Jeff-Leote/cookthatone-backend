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
interface IngredientResponse {
  id: string;
  name: string;
  defaultUnit: string;
}
interface RecipeResponse {
  id: string;
  recipeIngredients: { ingredientId: string; ingredient: { name: string } }[];
}

const ALREADY_EXISTS = 'Cet ingrédient existe déjà';
const NOT_FOUND = 'Ingrédient introuvable';
const ACCESS_DENIED = "Tu n'as pas accès à cette ressource";

// Renommage d'un ingrédient (#135) : le nom se corrige, les lignes qui
// pointent vers l'ingrédient suivent, et les règles d'unicité et
// d'appartenance restent celles des autres routes.
describe('Renommage d’un ingrédient (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let server: App;

  const uniqueSuffix = Date.now().toString().slice(-8);
  const makeUser = (label: string) => ({
    email: `e2e-rename-${label}-${uniqueSuffix}@test.local`,
    pseudo: `e2eren${label}${uniqueSuffix}`,
    password: 'motdepasse123',
  });
  const user1 = makeUser('a');
  const user2 = makeUser('b');
  const tokens: Record<string, string> = {};

  // Le limiteur global tolère 30 requêtes par minute et par IP : chaque requête
  // porte une IP source distincte pour que cette suite ne le déclenche pas.
  const nextIp = ipSource('ingredient-rename');
  const as = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'X-Forwarded-For': nextIp(),
  });

  async function register(user: ReturnType<typeof makeUser>) {
    await request(server).post('/auth/register').send(user).expect(201);
    await prisma.user.update({
      where: { email: user.email },
      data: { emailVerified: true },
    });
    const login = await request(server).post('/auth/login').send(user);
    return body<AuthResponse>(login).access_token;
  }

  const createIngredient = async (token: string, name: string) => {
    const res = await request(server)
      .post('/ingredients')
      .set(as(token))
      .send({ name, defaultUnit: 'G' })
      .expect(201);
    return body<IngredientResponse>(res);
  };

  const rename = (token: string, id: string, name: unknown) =>
    request(server).patch(`/ingredients/${id}`).set(as(token)).send({ name });

  const listNames = async (token: string) => {
    const res = await request(server)
      .get('/ingredients')
      .set(as(token))
      .expect(200);
    return body<IngredientResponse[]>(res).map((item) => item.name);
  };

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
    // Même pipe global qu'en production (main.ts).
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    await app.init();
    server = app.getHttpServer();
    prisma = app.get(PrismaService);

    tokens.user1 = await register(user1);
    tokens.user2 = await register(user2);
  });

  afterAll(async () => {
    // Les recettes et les ingrédients partent en cascade avec l'utilisateur.
    await prisma.user.deleteMany({
      where: { email: { in: [user1.email, user2.email] } },
    });
    await app.close();
  });

  it('renomme un ingrédient : visible dans la liste et dans une recette qui l’utilise', async () => {
    const typo = await createIngredient(tokens.user1, 'Farinne');
    const recipe = await request(server)
      .post('/recipes')
      .set(as(tokens.user1))
      .send({
        title: 'Gâteau renommage e2e',
        servings: 2,
        ingredients: [{ ingredientId: typo.id, quantity: 200, unit: 'G' }],
      })
      .expect(201);
    const recipeId = body<RecipeResponse>(recipe).id;

    const res = await rename(tokens.user1, typo.id, 'Farine').expect(200);
    const renamed = body<IngredientResponse>(res);
    expect(renamed).toMatchObject({
      id: typo.id,
      name: 'Farine',
      defaultUnit: 'G',
    });

    const names = await listNames(tokens.user1);
    expect(names).toContain('Farine');
    expect(names).not.toContain('Farinne');

    const detail = await request(server)
      .get(`/recipes/${recipeId}`)
      .set(as(tokens.user1))
      .expect(200);
    const lines = body<RecipeResponse>(detail).recipeIngredients;
    expect(lines).toHaveLength(1);
    expect(lines[0].ingredientId).toBe(typo.id);
    expect(lines[0].ingredient.name).toBe('Farine');
  });

  it('nettoie le balisage et met la première lettre en majuscule', async () => {
    const item = await createIngredient(tokens.user1, 'Cèpe');
    const res = await rename(tokens.user1, item.id, '  <b>cèpes</b>  secs ');
    expect(res.status).toBe(200);
    expect(body<IngredientResponse>(res).name).toBe('Cèpes secs');
  });

  it('refuse un nom déjà pris par un autre ingrédient, à la casse près (409)', async () => {
    const sugar = await createIngredient(tokens.user1, 'Sucre rename');
    const butter = await createIngredient(tokens.user1, 'Beurre rename');

    for (const name of ['Sucre rename', 'sucre rename', 'SUCRE RENAME']) {
      const res = await rename(tokens.user1, butter.id, name).expect(409);
      expect(body<ErrorResponse>(res).message).toBe(ALREADY_EXISTS);
    }

    const names = await listNames(tokens.user1);
    expect(names).toContain('Beurre rename');
    expect(names).toContain('Sucre rename');
    const unchanged = await prisma.ingredient.findUniqueOrThrow({
      where: { id: sugar.id },
    });
    expect(unchanged.name).toBe('Sucre rename');
  });

  it('autorise le même nom chez un autre utilisateur', async () => {
    await createIngredient(tokens.user1, 'Cannelle rename');
    const other = await createIngredient(tokens.user2, 'Canelle rename');

    const res = await rename(tokens.user2, other.id, 'Cannelle rename');
    expect(res.status).toBe(200);
    expect(body<IngredientResponse>(res).name).toBe('Cannelle rename');
  });

  it('autorise de ne changer que la casse du nom', async () => {
    // Donnée antérieure à la majuscule initiale : écrite directement en base.
    const legacy = await prisma.ingredient.create({
      data: {
        userId: (
          await prisma.user.findUniqueOrThrow({
            where: { email: user1.email },
          })
        ).id,
        name: 'poivre rename',
        defaultUnit: 'G',
      },
    });

    const res = await rename(tokens.user1, legacy.id, 'Poivre rename');
    expect(res.status).toBe(200);
    expect(body<IngredientResponse>(res).name).toBe('Poivre rename');
  });

  it('accepte le même nom sans erreur ni changement', async () => {
    const item = await createIngredient(tokens.user1, 'Levure rename');
    const res = await rename(tokens.user1, item.id, 'Levure rename');
    expect(res.status).toBe(200);
    expect(body<IngredientResponse>(res).name).toBe('Levure rename');
  });

  it('refuse de renommer l’ingrédient d’un autre utilisateur (403, nom inchangé)', async () => {
    const mine = await createIngredient(tokens.user1, 'Miel rename');

    const res = await rename(tokens.user2, mine.id, 'Miel pirate').expect(403);
    expect(body<ErrorResponse>(res).message).toBe(ACCESS_DENIED);

    const unchanged = await prisma.ingredient.findUniqueOrThrow({
      where: { id: mine.id },
    });
    expect(unchanged.name).toBe('Miel rename');
  });

  it('renvoie 404 pour un ingrédient inconnu', async () => {
    const res = await rename(
      tokens.user1,
      '00000000-0000-4000-8000-000000000000',
      'Inconnu',
    ).expect(404);
    expect(body<ErrorResponse>(res).message).toBe(NOT_FOUND);
  });

  it('accepte 120 caractères et refuse 121 en 400 sans écriture', async () => {
    const item = await createIngredient(tokens.user1, 'Sel rename');

    const tooLong = await rename(tokens.user1, item.id, 'a'.repeat(121)).expect(
      400,
    );
    expect(body<ErrorResponse>(tooLong).message).toEqual([
      'Le nom ne peut pas dépasser 120 caractères',
    ]);
    const unchanged = await prisma.ingredient.findUniqueOrThrow({
      where: { id: item.id },
    });
    expect(unchanged.name).toBe('Sel rename');

    const limit = await rename(tokens.user1, item.id, 'a'.repeat(120));
    expect(limit.status).toBe(200);
    expect(body<IngredientResponse>(limit).name).toHaveLength(120);
  });

  it('refuse un nom vide, d’espaces ou qui n’est pas une chaîne (400)', async () => {
    const item = await createIngredient(tokens.user1, 'Thym rename');
    for (const name of ['', '   ', 42]) {
      await rename(tokens.user1, item.id, name).expect(400);
    }
    const res = await rename(tokens.user1, item.id, '   ').expect(400);
    expect(body<ErrorResponse>(res).message).toEqual(['Le nom est requis']);
  });

  it('continue d’accepter une modification sans nom', async () => {
    const item = await createIngredient(tokens.user1, 'Lait rename');
    const res = await request(server)
      .patch(`/ingredients/${item.id}`)
      .set(as(tokens.user1))
      .send({ defaultUnit: 'KG' })
      .expect(200);
    expect(body<IngredientResponse>(res)).toMatchObject({
      id: item.id,
      name: 'Lait rename',
      defaultUnit: 'KG',
    });
  });

  it('renomme et change l’unité dans la même requête', async () => {
    const item = await createIngredient(tokens.user1, 'Crem rename');
    const res = await request(server)
      .patch(`/ingredients/${item.id}`)
      .set(as(tokens.user1))
      .send({ name: 'Crème rename', defaultUnit: 'KG' })
      .expect(200);
    expect(body<IngredientResponse>(res)).toMatchObject({
      name: 'Crème rename',
      defaultUnit: 'KG',
    });
  });

  it('ignore un champ userId du corps : le propriétaire ne change pas', async () => {
    const item = await createIngredient(tokens.user1, 'Cumin rename');
    const other = await prisma.user.findUniqueOrThrow({
      where: { email: user2.email },
    });

    const res = await request(server)
      .patch(`/ingredients/${item.id}`)
      .set(as(tokens.user1))
      .send({ name: 'Cumin moulu rename', userId: other.id })
      .expect(200);
    expect(body<IngredientResponse>(res).name).toBe('Cumin moulu rename');

    const stored = await prisma.ingredient.findUniqueOrThrow({
      where: { id: item.id },
    });
    const owner = await prisma.user.findUniqueOrThrow({
      where: { email: user1.email },
    });
    expect(stored.userId).toBe(owner.id);
    expect(stored.userId).not.toBe(other.id);
  });

  it('accepte un nom null sans effet (200, nom inchangé)', async () => {
    const item = await createIngredient(tokens.user1, 'Paprika rename');
    const res = await request(server)
      .patch(`/ingredients/${item.id}`)
      .set(as(tokens.user1))
      .send({ name: null })
      .expect(200);
    expect(body<IngredientResponse>(res)).toMatchObject({
      id: item.id,
      name: 'Paprika rename',
    });
  });

  it('annule tout quand le nom est pris pendant un changement d’unité (409, stock et unité inchangés)', async () => {
    const owner = await prisma.user.findUniqueOrThrow({
      where: { email: user1.email },
    });
    await createIngredient(tokens.user1, 'Amande rename');
    const item = await createIngredient(tokens.user1, 'Noisette rename');
    await prisma.stock.create({
      data: {
        userId: owner.id,
        ingredientId: item.id,
        quantity: 1500,
        unit: 'G',
      },
    });

    const res = await request(server)
      .patch(`/ingredients/${item.id}`)
      .set(as(tokens.user1))
      .send({ name: 'amande rename', defaultUnit: 'KG' })
      .expect(409);
    expect(body<ErrorResponse>(res).message).toBe(ALREADY_EXISTS);

    const stored = await prisma.ingredient.findUniqueOrThrow({
      where: { id: item.id },
    });
    expect(stored.name).toBe('Noisette rename');
    expect(stored.defaultUnit).toBe('G');
    const stocks = await prisma.stock.findMany({
      where: { ingredientId: item.id },
    });
    expect(stocks).toHaveLength(1);
    expect(stocks[0]).toMatchObject({ quantity: 1500, unit: 'G' });
  });
});
