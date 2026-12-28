import { Test, TestingModule } from '@nestjs/testing';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { INestApplication, Logger, ValidationPipe } from '@nestjs/common';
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
interface EntityId {
  id: string;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;

// Restitution du stock dans la bonne unité (#147) : l'unité d'un ingrédient
// change entre la validation d'un repas et sa dévalidation (ou sa revalidation
// avec une autre recette). Le stock est converti par le changement d'unité,
// l'historique des consommations garde l'unité d'origine : la restitution doit
// convertir, jamais ajouter la quantité brute.
describe('Restitution du stock après un changement d’unité (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let server: App;
  let token: string;
  let userId: string;

  const uniqueSuffix = Date.now().toString().slice(-8);
  const user = {
    email: `e2e-unite-${uniqueSuffix}@test.local`,
    pseudo: `e2eunite${uniqueSuffix}`,
    password: 'motdepasse123',
  };

  // Le limiteur global tolère 30 requêtes par minute et par IP : chaque requête
  // porte une IP source distincte pour que cette suite ne le déclenche pas.
  const nextIp = ipSource('restitution-unite-stock');
  const authed = () => ({
    Authorization: `Bearer ${token}`,
    'X-Forwarded-For': nextIp(),
  });

  const base = new Date(Date.now() + 90 * MS_PER_DAY);
  let dayCount = 0;
  const nextDay = () =>
    new Date(base.getTime() + dayCount++ * MS_PER_DAY)
      .toISOString()
      .slice(0, 10);

  let scenarioCount = 0;

  const createIngredient = async (name: string, defaultUnit: string) => {
    const res = await request(server)
      .post('/ingredients')
      .set(authed())
      .send({ name, defaultUnit })
      .expect(201);
    return body<EntityId>(res).id;
  };

  const setStock = (ingredientId: string, quantity: number, unit: string) =>
    request(server)
      .post('/stock')
      .set(authed())
      .send({ ingredientId, quantity, unit })
      .expect(201);

  const createRecipe = async (
    title: string,
    ingredients: { ingredientId: string; quantity: number; unit: string }[],
  ) => {
    const res = await request(server)
      .post('/recipes')
      .set(authed())
      .send({ title, servings: 2, ingredients })
      .expect(201);
    return body<EntityId>(res).id;
  };

  const plan = async (recipeId: string) => {
    const res = await request(server)
      .post('/calendar')
      .set(authed())
      .send({
        recipeId,
        plannedDate: nextDay(),
        mealSlot: 'MIDI',
        servings: 2,
      })
      .expect(201);
    return body<EntityId>(res).id;
  };

  const validateMeal = (
    entryId: string,
    done: boolean,
    actualRecipeId?: string,
  ) =>
    request(server)
      .patch(`/calendar/${entryId}/validate`)
      .set(authed())
      .send({ done, ...(actualRecipeId ? { actualRecipeId } : {}) });

  const changeUnit = (ingredientId: string, defaultUnit: string) =>
    request(server)
      .patch(`/ingredients/${ingredientId}`)
      .set(authed())
      .send({ defaultUnit })
      .expect(200);

  const stockRow = (ingredientId: string) =>
    prisma.stock.findUnique({
      where: { userId_ingredientId: { userId, ingredientId } },
    });

  const consumptionRow = (entryId: string, ingredientId: string) =>
    prisma.calendarEntryConsumption.findUnique({
      where: {
        calendarEntryId_ingredientId: {
          calendarEntryId: entryId,
          ingredientId,
        },
      },
    });

  // Ingrédient neuf, stock de départ, recette qui en consomme `lineQuantity`
  // et repas planifié : chaque scénario a ses propres données.
  const scenario = async (options: {
    unit: string;
    stockQuantity: number;
    lineQuantity: number;
  }) => {
    const label = `${uniqueSuffix}-${scenarioCount++}`;
    const ingredientId = await createIngredient(
      `Ingrédient unité ${label}`,
      options.unit,
    );
    await setStock(ingredientId, options.stockQuantity, options.unit);
    const recipeId = await createRecipe(`Recette unité ${label}`, [
      {
        ingredientId,
        quantity: options.lineQuantity,
        unit: options.unit,
      },
    ]);
    const entryId = await plan(recipeId);
    return { label, ingredientId, recipeId, entryId };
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
    // Serveur démarré une fois, comme les suites de concurrence : supertest ne
    // l'ouvre et ne le referme pas à chaque requête.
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
  });

  afterAll(async () => {
    // Si `beforeAll` a échoué avant l'initialisation, on laisse paraître
    // l'erreur d'origine plutôt que d'en ajouter une au nettoyage.
    if (prisma) {
      // Retrouvé par son adresse : le compte existe même si `beforeAll` a
      // échoué avant d'assigner `userId`.
      const owner = await prisma.user.findUnique({
        where: { email: user.email },
        select: { id: true },
      });
      if (owner) {
        // Les ingrédients sont protégés par ON DELETE RESTRICT : on vide les
        // tables qui les référencent avant de supprimer l'utilisateur.
        // Les entrées du calendrier emportent leur historique de consommation.
        await prisma.calendarEntry.deleteMany({ where: { userId: owner.id } });
        await prisma.recipeIngredient.deleteMany({
          where: { recipe: { userId: owner.id } },
        });
        await prisma.stock.deleteMany({ where: { userId: owner.id } });
        await prisma.user.deleteMany({ where: { id: owner.id } });
      }
    }
    if (app) {
      await app.close();
    }
  });

  describe('dévalidation', () => {
    it('g vers kg : le stock reçoit 0,2 kg (et non 200)', async () => {
      const { ingredientId, entryId } = await scenario({
        unit: 'G',
        stockQuantity: 500,
        lineQuantity: 200,
      });
      await validateMeal(entryId, true).expect(200);
      expect((await stockRow(ingredientId))?.quantity).toBe(300);

      await changeUnit(ingredientId, 'KG');
      const converted = await stockRow(ingredientId);
      expect(converted?.unit).toBe('KG');
      expect(converted?.quantity).toBeCloseTo(0.3, 3);
      // L'historique garde l'unité d'origine.
      const consumption = await consumptionRow(entryId, ingredientId);
      expect(consumption?.unit).toBe('G');
      expect(consumption?.quantity).toBe(200);

      await validateMeal(entryId, false).expect(200);

      const restored = await stockRow(ingredientId);
      expect(restored?.unit).toBe('KG');
      expect(restored?.quantity).toBeCloseTo(0.5, 3);
      expect(await consumptionRow(entryId, ingredientId)).toBeNull();
    });

    it('kg vers g : le stock reçoit 200 g (et non 0,2)', async () => {
      const { ingredientId, entryId } = await scenario({
        unit: 'KG',
        stockQuantity: 1,
        lineQuantity: 0.2,
      });
      await validateMeal(entryId, true).expect(200);
      expect((await stockRow(ingredientId))?.quantity).toBeCloseTo(0.8, 3);

      await changeUnit(ingredientId, 'G');
      expect((await stockRow(ingredientId))?.quantity).toBeCloseTo(800, 3);

      await validateMeal(entryId, false).expect(200);

      const restored = await stockRow(ingredientId);
      expect(restored?.unit).toBe('G');
      expect(restored?.quantity).toBeCloseTo(1000, 3);
    });

    it("sans changement d'unité : la quantité consommée est rendue telle quelle", async () => {
      const { ingredientId, entryId } = await scenario({
        unit: 'G',
        stockQuantity: 500,
        lineQuantity: 200,
      });
      await validateMeal(entryId, true).expect(200);
      expect((await stockRow(ingredientId))?.quantity).toBe(300);

      await validateMeal(entryId, false).expect(200);

      const restored = await stockRow(ingredientId);
      expect(restored?.unit).toBe('G');
      expect(restored?.quantity).toBe(500);
    });

    it("ligne de stock absente : créée dans l'unité actuelle, quantité convertie", async () => {
      const { ingredientId, entryId } = await scenario({
        unit: 'G',
        stockQuantity: 200,
        lineQuantity: 200,
      });
      await validateMeal(entryId, true).expect(200);
      // Tout le stock est consommé : la ligne disparaît.
      expect(await stockRow(ingredientId)).toBeNull();

      await changeUnit(ingredientId, 'KG');
      await validateMeal(entryId, false).expect(200);

      const created = await stockRow(ingredientId);
      expect(created?.unit).toBe('KG');
      expect(created?.quantity).toBeCloseTo(0.2, 3);
    });

    describe('conversion impossible', () => {
      let warn: jest.SpyInstance<
        void,
        [message: unknown, ...optionalParams: unknown[]]
      >;

      beforeEach(() => {
        warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
      });

      afterEach(() => {
        warn.mockRestore();
      });

      // Seuls les avertissements d'unités incompatibles de ce parcours comptent :
      // d'autres journaux de l'application ne doivent pas fausser le décompte.
      const incompatibilityWarnings = () =>
        warn.mock.calls
          .map((call) => String(call[0]))
          .filter((message) => message.includes('Unités incompatibles'));

      it('stock existant : stock inchangé, avertissement journalisé, aucune erreur serveur', async () => {
        const { ingredientId, entryId } = await scenario({
          unit: 'G',
          stockQuantity: 500,
          lineQuantity: 200,
        });
        await validateMeal(entryId, true).expect(200);
        // Donnée ancienne : le stock est compté en pièces, sans équivalent en g.
        await prisma.stock.update({
          where: { userId_ingredientId: { userId, ingredientId } },
          data: { quantity: 3, unit: 'PIECE' },
        });

        const res = await validateMeal(entryId, false);

        expect(res.status).toBe(200);
        const untouched = await stockRow(ingredientId);
        expect(untouched?.quantity).toBe(3);
        expect(untouched?.unit).toBe('PIECE');
        expect(await consumptionRow(entryId, ingredientId)).toBeNull();
        const messages = incompatibilityWarnings();
        expect(messages).toHaveLength(1);
        expect(messages.join(' ')).not.toContain(userId);
      });

      it("stock absent : ligne recréée dans l'unité de la consommation, avec un avertissement, aucune erreur serveur", async () => {
        const { ingredientId, entryId } = await scenario({
          unit: 'G',
          stockQuantity: 200,
          lineQuantity: 200,
        });
        await validateMeal(entryId, true).expect(200);
        expect(await stockRow(ingredientId)).toBeNull();
        // Donnée ancienne : l'unité de l'ingrédient n'a aucun équivalent en g.
        await prisma.ingredient.update({
          where: { id: ingredientId },
          data: { defaultUnit: 'PIECE' },
        });

        const res = await validateMeal(entryId, false);

        expect(res.status).toBe(200);
        // Rien n'est perdu : l'historique est effacé, la quantité revient en g.
        const recreated = await stockRow(ingredientId);
        expect(recreated?.unit).toBe('G');
        expect(recreated?.quantity).toBe(200);
        expect(await consumptionRow(entryId, ingredientId)).toBeNull();
        const messages = incompatibilityWarnings();
        expect(messages).toHaveLength(1);
        expect(messages.join(' ')).not.toContain(userId);
      });
    });
  });

  describe('revalidation avec une autre recette', () => {
    // Recette de remplacement : 50 g du même ingrédient.
    const otherRecipe = (ingredientId: string, label: string, unit: string) =>
      createRecipe(`Autre recette unité ${label}`, [
        { ingredientId, quantity: 50, unit },
      ]);

    it('g vers kg : 0,2 kg rendus puis 0,05 kg consommés', async () => {
      const { ingredientId, entryId, label } = await scenario({
        unit: 'G',
        stockQuantity: 500,
        lineQuantity: 200,
      });
      const otherId = await otherRecipe(ingredientId, label, 'G');
      await validateMeal(entryId, true).expect(200);
      await changeUnit(ingredientId, 'KG');

      await validateMeal(entryId, true, otherId).expect(200);

      const stock = await stockRow(ingredientId);
      expect(stock?.unit).toBe('KG');
      // 0,3 kg + 0,2 kg rendus - 0,05 kg consommés.
      expect(stock?.quantity).toBeCloseTo(0.45, 3);
      const consumption = await consumptionRow(entryId, ingredientId);
      expect(consumption?.unit).toBe('KG');
      expect(consumption?.quantity).toBeCloseTo(0.05, 3);
    });

    it('kg vers g : 200 g rendus puis 50 g consommés', async () => {
      const { ingredientId, entryId, label } = await scenario({
        unit: 'KG',
        stockQuantity: 1,
        lineQuantity: 0.2,
      });
      const otherId = await otherRecipe(ingredientId, label, 'G');
      await validateMeal(entryId, true).expect(200);
      await changeUnit(ingredientId, 'G');

      await validateMeal(entryId, true, otherId).expect(200);

      const stock = await stockRow(ingredientId);
      expect(stock?.unit).toBe('G');
      // 800 g + 200 g rendus - 50 g consommés.
      expect(stock?.quantity).toBeCloseTo(950, 3);
      const consumption = await consumptionRow(entryId, ingredientId);
      expect(consumption?.unit).toBe('G');
      expect(consumption?.quantity).toBeCloseTo(50, 3);
    });

    it("sans changement d'unité : même résultat qu'avant", async () => {
      const { ingredientId, entryId, label } = await scenario({
        unit: 'G',
        stockQuantity: 500,
        lineQuantity: 200,
      });
      const otherId = await otherRecipe(ingredientId, label, 'G');
      await validateMeal(entryId, true).expect(200);

      await validateMeal(entryId, true, otherId).expect(200);

      expect((await stockRow(ingredientId))?.quantity).toBe(450);
      expect((await consumptionRow(entryId, ingredientId))?.quantity).toBe(50);
    });
  });
});
