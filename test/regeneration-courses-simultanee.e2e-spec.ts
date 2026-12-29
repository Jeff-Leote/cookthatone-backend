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
interface ShoppingListResponse {
  id: string;
  items: { id: string }[];
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
const NEEDED = 200;
const VALIDATED_MESSAGE =
  'Cette liste de courses est déjà validée, dévalidez-la avant de la régénérer';

const sleep = (ms: number) =>
  new Promise<void>((resolve) => setTimeout(resolve, ms));

// Régénérer une liste pendant qu'elle est validée ou dévalidée (#148) : les deux
// demandes verrouillent dans le même ordre, aucune ne finit en erreur serveur et
// le stock n'est jamais crédité ou débité deux fois.
describe('Régénération et validation simultanées d’une liste de courses (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let server: App;

  const uniqueSuffix = Date.now().toString().slice(-8);
  const user = {
    email: `e2e-regen-${uniqueSuffix}@test.local`,
    pseudo: `e2eregen${uniqueSuffix}`,
    password: 'motdepasse123',
  };
  let token: string;
  let userId = '';
  let ingredientId: string;
  let listId: string;

  // Le limiteur global tolère 30 requêtes par minute et par IP : chaque requête
  // porte une IP source distincte pour que cette suite ne le déclenche pas.
  const nextIp = ipSource('regeneration-courses-simultanee');
  const authed = () => ({
    Authorization: `Bearer ${token}`,
    'X-Forwarded-For': nextIp(),
  });

  const day = new Date(Date.now() + 90 * MS_PER_DAY).toISOString().slice(0, 10);

  const generate = () =>
    request(server)
      .post('/shopping/generate')
      .set(authed())
      .send({ periodStart: day, periodEnd: day });
  const validate = () =>
    request(server).post(`/shopping/${listId}/validate`).set(authed());
  const unvalidate = () =>
    request(server).post(`/shopping/${listId}/unvalidate`).set(authed());

  // Lance `send` après `delayMs`, pour faire varier le moment où les deux
  // demandes se croisent.
  const later = async (delayMs: number, send: () => request.Test) => {
    await sleep(delayMs);
    return send();
  };

  const stockQuantity = async () =>
    (await prisma.stock.findMany({ where: { userId } })).reduce(
      (total, row) => total + row.quantity,
      0,
    );

  const readList = () =>
    prisma.shoppingList.findUniqueOrThrow({
      where: { id: listId },
      include: { items: true },
    });

  // État de départ d'un tour : liste non validée, son article coché, aucun stock.
  const resetToChecked = async () => {
    await prisma.stock.deleteMany({ where: { userId } });
    await prisma.shoppingItem.updateMany({
      where: { listId },
      data: { checked: true, purchasedQuantity: 0 },
    });
    await prisma.shoppingList.update({
      where: { id: listId },
      data: { validated: false },
    });
  };

  // État de départ d'un tour : liste validée, son article acheté, stock crédité.
  const resetToValidated = async () => {
    await prisma.stock.deleteMany({ where: { userId } });
    await prisma.shoppingItem.updateMany({
      where: { listId },
      data: { checked: true, purchasedQuantity: NEEDED },
    });
    await prisma.stock.create({
      data: { userId, ingredientId, quantity: NEEDED, unit: 'G' },
    });
    await prisma.shoppingList.update({
      where: { id: listId },
      data: { validated: true },
    });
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
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, transform: true }),
    );
    // Serveur démarré une fois : sinon supertest l'ouvre pour la première requête
    // d'une rafale et le referme dès qu'elle se termine (`ECONNRESET` possible).
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
    prisma = app.get(PrismaService);

    await request(server).post('/auth/register').send(user).expect(201);
    await prisma.user.update({
      where: { email: user.email },
      data: { emailVerified: true },
    });
    const login = await request(server).post('/auth/login').send(user);
    token = body<AuthResponse>(login).access_token;
    userId = (
      await prisma.user.findUniqueOrThrow({
        where: { email: user.email },
        select: { id: true },
      })
    ).id;

    const ingredient = await request(server)
      .post('/ingredients')
      .set(authed())
      .send({ name: 'Semoule régénération e2e', defaultUnit: 'G' })
      .expect(201);
    ingredientId = body<EntityId>(ingredient).id;
    const recipe = await request(server)
      .post('/recipes')
      .set(authed())
      .send({
        title: 'Plat régénération',
        servings: 2,
        ingredients: [{ ingredientId, quantity: NEEDED, unit: 'G' }],
      })
      .expect(201);
    await request(server)
      .post('/calendar')
      .set(authed())
      .send({
        recipeId: body<EntityId>(recipe).id,
        plannedDate: day,
        mealSlot: 'MIDI',
        servings: 2,
      })
      .expect(201);

    const generated = await generate().expect(201);
    const list = body<ShoppingListResponse[]>(generated)[0];
    listId = list.id;
    expect(list.items).toHaveLength(1);
  });

  afterAll(async () => {
    // Si `beforeAll` a échoué avant l'initialisation, on laisse paraître
    // l'erreur d'origine plutôt que d'en ajouter une au nettoyage.
    if (prisma && userId) {
      // Les ingrédients sont protégés par ON DELETE RESTRICT : on vide les
      // tables qui les référencent avant de supprimer l'utilisateur.
      await prisma.calendarEntry.deleteMany({ where: { userId } });
      await prisma.shoppingItem.deleteMany({ where: { list: { userId } } });
      await prisma.recipeIngredient.deleteMany({
        where: { recipe: { userId } },
      });
      await prisma.stock.deleteMany({ where: { userId } });
      await prisma.user.deleteMany({ where: { id: userId } });
    }
    if (app) {
      await app.close();
    }
  });

  describe('régénération et validation de la même liste', () => {
    // Délais (ms) avant la validation, pour que les deux demandes se croisent à
    // des moments différents de la régénération.
    const ROUNDS = Array.from({ length: 16 }, (_, index) => index * 4);

    it('aucune erreur serveur, un état cohérent et le stock crédité au plus une fois', async () => {
      for (const delayMs of ROUNDS) {
        await resetToChecked();
        const before = await readList();
        const originalItemId = before.items[0].id;

        const [regenerated, validated] = await Promise.all([
          generate(),
          later(delayMs, validate),
        ]);

        // La validation aboutit toujours : la liste n'était pas validée.
        expect(validated.status).toBe(201);
        // La régénération aboutit, ou est refusée parce que la validation est
        // passée la première.
        expect([201, 409]).toContain(regenerated.status);
        if (regenerated.status === 409) {
          expect(body<ErrorResponse>(regenerated).message).toBe(
            VALIDATED_MESSAGE,
          );
        }

        const list = await readList();
        const purchased = list.items.reduce(
          (total, item) => total + item.purchasedQuantity,
          0,
        );
        expect(list.validated).toBe(true);
        expect(list.items).toHaveLength(1);
        // Jamais de stock crédité sans article acheté, ni l'inverse.
        expect(await stockQuantity()).toBe(purchased);
        if (regenerated.status === 409) {
          // Validation d'abord : les articles d'origine sont achetés.
          expect(list.items[0].id).toBe(originalItemId);
          expect(purchased).toBe(NEEDED);
        } else {
          // Régénération d'abord : nouveaux articles, rien à acheter ni à créditer.
          expect(list.items[0].id).not.toBe(originalItemId);
          expect(list.items[0].checked).toBe(false);
          expect(purchased).toBe(0);
        }
      }
    });
  });

  describe('régénération et dévalidation de la même liste', () => {
    const ROUNDS = Array.from({ length: 6 }, (_, index) => index * 6);

    it('aucune erreur serveur et le stock n’est retiré qu’une fois', async () => {
      for (const delayMs of ROUNDS) {
        await resetToValidated();

        const [regenerated, undone] = await Promise.all([
          generate(),
          later(delayMs, unvalidate),
        ]);

        expect(undone.status).toBe(201);
        expect([201, 409]).toContain(regenerated.status);
        if (regenerated.status === 409) {
          expect(body<ErrorResponse>(regenerated).message).toBe(
            VALIDATED_MESSAGE,
          );
        }
        const list = await readList();
        expect(list.validated).toBe(false);
        expect(list.items).toHaveLength(1);
        expect(list.items[0].purchasedQuantity).toBe(0);
        expect(await stockQuantity()).toBe(0);
      }
    });
  });

  describe('plusieurs régénérations simultanées de la même liste', () => {
    it('toutes aboutissent et la liste garde un seul article', async () => {
      for (let round = 0; round < 4; round++) {
        await resetToChecked();

        const responses = await Promise.all(
          Array.from({ length: 4 }, () => generate()),
        );

        expect(responses.map((res) => res.status)).toEqual([
          201, 201, 201, 201,
        ]);
        const list = await readList();
        expect(list.validated).toBe(false);
        expect(list.items).toHaveLength(1);
        expect(list.items[0].quantityNeeded).toBe(NEEDED);
      }
    });
  });

  describe('liste déjà validée', () => {
    it('la régénération reste refusée avec le message habituel et ne touche à rien', async () => {
      await resetToValidated();

      const res = await generate();

      expect(res.status).toBe(409);
      expect(body<ErrorResponse>(res).message).toBe(VALIDATED_MESSAGE);
      const list = await readList();
      expect(list.validated).toBe(true);
      expect(list.items[0].purchasedQuantity).toBe(NEEDED);
      expect(await stockQuantity()).toBe(NEEDED);
    });
  });
});
