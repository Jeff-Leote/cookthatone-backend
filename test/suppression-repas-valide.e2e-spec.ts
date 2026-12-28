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
interface EntityId {
  id: string;
}

const MS_PER_DAY = 24 * 60 * 60 * 1000;
// Tours de la course entre validation et suppression : assez pour que les deux
// demandes se croisent dans des ordres différents.
const ROUNDS = 8;
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// Suppression d'un repas déjà validé (#143) : le stock consommé est rendu, comme
// pour une dévalidation suivie d'une suppression, et une validation simultanée
// ne laisse jamais de consommation orpheline ni de stock débité pour rien.
describe('Suppression d’un repas validé (e2e)', () => {
  let app: INestApplication<App>;
  let prisma: PrismaService;
  let server: App;

  const uniqueSuffix = Date.now().toString().slice(-8);
  const makeUser = (label: string) => ({
    email: `e2e-suppr-${label}-${uniqueSuffix}@test.local`,
    pseudo: `e2esuppr${label}${uniqueSuffix}`,
    password: 'motdepasse123',
  });
  const owner = makeUser('a');
  const other = makeUser('b');
  let ownerToken: string;
  let otherToken: string;
  let ownerId: string;
  let otherId: string;

  // Le limiteur global tolère 30 requêtes par minute et par IP : chaque requête
  // porte une IP source distincte pour que cette suite ne le déclenche pas.
  const nextIp = ipSource('suppression-repas-valide');
  const as = (token: string) => ({
    Authorization: `Bearer ${token}`,
    'X-Forwarded-For': nextIp(),
  });

  const base = new Date(Date.now() + 120 * MS_PER_DAY);
  let dayCount = 0;
  const nextDay = () =>
    new Date(base.getTime() + dayCount++ * MS_PER_DAY)
      .toISOString()
      .slice(0, 10);

  let scenarioCount = 0;

  const register = async (user: ReturnType<typeof makeUser>) => {
    await request(server).post('/auth/register').send(user).expect(201);
    await prisma.user.update({
      where: { email: user.email },
      data: { emailVerified: true },
    });
    const login = await request(server).post('/auth/login').send(user);
    return body<AuthResponse>(login).access_token;
  };

  const createIngredient = async (name: string, defaultUnit: string) => {
    const res = await request(server)
      .post('/ingredients')
      .set(as(ownerToken))
      .send({ name, defaultUnit })
      .expect(201);
    return body<EntityId>(res).id;
  };

  const setStock = (ingredientId: string, quantity: number, unit: string) =>
    request(server)
      .post('/stock')
      .set(as(ownerToken))
      .send({ ingredientId, quantity, unit })
      .expect(201);

  const createRecipe = async (
    title: string,
    ingredients: { ingredientId: string; quantity: number; unit: string }[],
  ) => {
    const res = await request(server)
      .post('/recipes')
      .set(as(ownerToken))
      .send({ title, servings: 2, ingredients })
      .expect(201);
    return body<EntityId>(res).id;
  };

  const plan = async (recipeId: string) => {
    const res = await request(server)
      .post('/calendar')
      .set(as(ownerToken))
      .send({
        recipeId,
        plannedDate: nextDay(),
        mealSlot: 'MIDI',
        servings: 2,
      })
      .expect(201);
    return body<EntityId>(res).id;
  };

  const validateMeal = (entryId: string, done: boolean) =>
    request(server)
      .patch(`/calendar/${entryId}/validate`)
      .set(as(ownerToken))
      .send({ done });

  const deleteMeal = (entryId: string, token = ownerToken) =>
    request(server).delete(`/calendar/${entryId}`).set(as(token));

  const changeUnit = (ingredientId: string, defaultUnit: string) =>
    request(server)
      .patch(`/ingredients/${ingredientId}`)
      .set(as(ownerToken))
      .send({ defaultUnit })
      .expect(200);

  const stockRow = (ingredientId: string) =>
    prisma.stock.findUnique({
      where: { userId_ingredientId: { userId: ownerId, ingredientId } },
    });

  const entryRow = (entryId: string) =>
    prisma.calendarEntry.findUnique({ where: { id: entryId } });

  const consumptionRows = (entryId: string) =>
    prisma.calendarEntryConsumption.findMany({
      where: { calendarEntryId: entryId },
    });

  // Attend (jusqu'à 5 s) qu'une session soit bloquée sur un verrou tenu par la
  // session `holderPid` et exécute la suppression d'un repas : preuve que la
  // suppression a rencontré le verrou de ligne avant sa libération.
  const waitForDeletionBlockedBy = async (holderPid: number) => {
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const rows = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE wait_event_type = 'Lock'
          AND ${holderPid}::int = ANY(pg_blocking_pids(pid))
          AND query ILIKE 'DELETE FROM%calendar_entries%'`;
      if (rows[0].n > 0) {
        return;
      }
      await sleep(25);
    }
    throw new Error(
      'La suppression n’a pas été vue en attente du verrou de ligne dans les 5 s',
    );
  };

  // Ingrédient neuf, stock de départ, recette qui en consomme `lineQuantity`
  // et repas planifié : chaque scénario a ses propres données.
  const scenario = async (options: {
    unit?: string;
    stockQuantity?: number | null;
    lineQuantity?: number;
  }) => {
    const unit = options.unit ?? 'G';
    const label = `${uniqueSuffix}-${scenarioCount++}`;
    const ingredientId = await createIngredient(
      `Ingrédient suppr ${label}`,
      unit,
    );
    if (options.stockQuantity !== null) {
      await setStock(ingredientId, options.stockQuantity ?? 500, unit);
    }
    const recipeId = await createRecipe(`Recette suppr ${label}`, [
      { ingredientId, quantity: options.lineQuantity ?? 200, unit },
    ]);
    const entryId = await plan(recipeId);
    return { ingredientId, recipeId, entryId };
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
    // Serveur démarré une fois : supertest ne l'ouvre et ne le referme pas à
    // chaque requête (utile pour les demandes simultanées).
    await app.listen(0, '127.0.0.1');
    server = app.getHttpServer();
    prisma = app.get(PrismaService);

    ownerToken = await register(owner);
    otherToken = await register(other);
    ownerId = (
      await prisma.user.findUniqueOrThrow({
        where: { email: owner.email },
        select: { id: true },
      })
    ).id;
    otherId = (
      await prisma.user.findUniqueOrThrow({
        where: { email: other.email },
        select: { id: true },
      })
    ).id;
  });

  afterAll(async () => {
    // Si `beforeAll` a échoué avant l'initialisation, on laisse paraître
    // l'erreur d'origine plutôt que d'en ajouter une au nettoyage.
    if (prisma) {
      const ids = [ownerId, otherId].filter((id): id is string => Boolean(id));
      if (ids.length > 0) {
        // Les ingrédients sont protégés par ON DELETE RESTRICT : on vide les
        // tables qui les référencent avant de supprimer les utilisateurs.
        // Les entrées du calendrier emportent leur historique de consommation.
        await prisma.calendarEntry.deleteMany({
          where: { userId: { in: ids } },
        });
        await prisma.recipeIngredient.deleteMany({
          where: { recipe: { userId: { in: ids } } },
        });
        await prisma.stock.deleteMany({ where: { userId: { in: ids } } });
        await prisma.user.deleteMany({ where: { id: { in: ids } } });
      }
    }
    if (app) {
      await app.close();
    }
  });

  describe('suppression sans concurrence', () => {
    it('valide (500 g vers 300 g) puis supprime : 204, stock rendu à 500 g, ni entrée ni consommation', async () => {
      const { ingredientId, entryId } = await scenario({});
      await validateMeal(entryId, true).expect(200);
      expect((await stockRow(ingredientId))?.quantity).toBe(300);
      expect(await consumptionRows(entryId)).toHaveLength(1);

      const res = await deleteMeal(entryId);

      expect(res.status).toBe(204);
      expect(res.body).toEqual({});
      expect((await stockRow(ingredientId))?.quantity).toBe(500);
      expect(await entryRow(entryId)).toBeNull();
      expect(await consumptionRows(entryId)).toHaveLength(0);
    });

    it('supprime un repas non validé : 204, stock inchangé', async () => {
      const { ingredientId, entryId } = await scenario({});

      await deleteMeal(entryId).expect(204);

      expect((await stockRow(ingredientId))?.quantity).toBe(500);
      expect(await entryRow(entryId)).toBeNull();
    });

    it('supprime un repas dévalidé : le stock a déjà été rendu, rien n’est rendu deux fois', async () => {
      const { ingredientId, entryId } = await scenario({});
      await validateMeal(entryId, true).expect(200);
      await validateMeal(entryId, false).expect(200);

      await deleteMeal(entryId).expect(204);

      expect((await stockRow(ingredientId))?.quantity).toBe(500);
    });

    it('rend le stock dans la bonne unité après un changement d’unité (g vers kg)', async () => {
      const { ingredientId, entryId } = await scenario({});
      await validateMeal(entryId, true).expect(200);
      await changeUnit(ingredientId, 'KG');
      expect((await stockRow(ingredientId))?.quantity).toBeCloseTo(0.3, 3);

      await deleteMeal(entryId).expect(204);

      const restored = await stockRow(ingredientId);
      expect(restored?.unit).toBe('KG');
      expect(restored?.quantity).toBeCloseTo(0.5, 3);
      expect(await entryRow(entryId)).toBeNull();
    });

    it('recrée la ligne de stock épuisée par le repas', async () => {
      const { ingredientId, entryId } = await scenario({
        stockQuantity: 200,
      });
      await validateMeal(entryId, true).expect(200);
      expect(await stockRow(ingredientId)).toBeNull();

      await deleteMeal(entryId).expect(204);

      expect((await stockRow(ingredientId))?.quantity).toBe(200);
    });

    it('repas validé sans consommation (aucun stock) : 204, rien à rendre', async () => {
      const { ingredientId, entryId } = await scenario({
        stockQuantity: null,
      });
      await validateMeal(entryId, true).expect(200);
      expect(await consumptionRows(entryId)).toHaveLength(0);

      await deleteMeal(entryId).expect(204);

      expect(await stockRow(ingredientId)).toBeNull();
      expect(await entryRow(entryId)).toBeNull();
    });

    it('supprimer deux fois : 204 puis 404, le stock n’est rendu qu’une fois', async () => {
      const { ingredientId, entryId } = await scenario({});
      await validateMeal(entryId, true).expect(200);

      await deleteMeal(entryId).expect(204);
      const second = await deleteMeal(entryId);

      expect(second.status).toBe(404);
      expect((await stockRow(ingredientId))?.quantity).toBe(500);
    });

    it('un autre utilisateur reçoit 403 : repas, consommation et stock intacts', async () => {
      const { ingredientId, entryId } = await scenario({});
      await validateMeal(entryId, true).expect(200);

      const res = await deleteMeal(entryId, otherToken);

      expect(res.status).toBe(403);
      expect((await entryRow(entryId))?.done).toBe(true);
      expect(await consumptionRows(entryId)).toHaveLength(1);
      expect((await stockRow(ingredientId))?.quantity).toBe(300);
    });
  });

  describe('suppression et validation simultanées', () => {
    // Un seul des deux états est acceptable à la fin : soit le repas est
    // supprimé et le stock est revenu à son niveau de départ, soit la
    // suppression a été refusée proprement et le stock correspond exactement
    // aux consommations qui restent.
    const expectCoherent = async (
      ingredientId: string,
      entryId: string,
      deletion: request.Response,
    ) => {
      const stock = (await stockRow(ingredientId))?.quantity ?? 0;
      const consumptions = await consumptionRows(entryId);
      const consumed = consumptions.reduce(
        (total, row) => total + row.quantity,
        0,
      );
      expect(stock + consumed).toBe(500);
      if (deletion.status === 204) {
        expect(await entryRow(entryId)).toBeNull();
        expect(consumptions).toHaveLength(0);
        expect(stock).toBe(500);
      } else {
        expect([409, 503]).toContain(deletion.status);
        expect(await entryRow(entryId)).not.toBeNull();
      }
    };

    it(`validation et suppression envoyées ensemble (${ROUNDS} tours) : état final cohérent`, async () => {
      for (let round = 0; round < ROUNDS; round++) {
        const { ingredientId, entryId } = await scenario({});

        const [validation, deletion] = await Promise.all([
          validateMeal(entryId, true).then((res) => res),
          deleteMeal(entryId).then((res) => res),
        ]);

        // Validation : soit passée avant la suppression, soit un 404 propre
        // (repas déjà supprimé), jamais une erreur serveur.
        expect([200, 404, 409, 503]).toContain(validation.status);
        expect([204, 409, 503]).toContain(deletion.status);
        await expectCoherent(ingredientId, entryId, deletion);
      }
    });

    it(`deux suppressions et une validation ensemble (${ROUNDS} tours) : le stock n’est rendu qu’une fois`, async () => {
      for (let round = 0; round < ROUNDS; round++) {
        const { ingredientId, entryId } = await scenario({});
        await validateMeal(entryId, true).expect(200);

        const [first, second, validation] = await Promise.all([
          deleteMeal(entryId).then((res) => res),
          deleteMeal(entryId).then((res) => res),
          validateMeal(entryId, true).then((res) => res),
        ]);

        expect(first.status === 204 || second.status === 204).toBe(true);
        expect([204, 404, 409, 503]).toContain(first.status);
        expect([204, 404, 409, 503]).toContain(second.status);
        expect([200, 404, 409, 503]).toContain(validation.status);
        if (first.status === 204 || second.status === 204) {
          expect(await entryRow(entryId)).toBeNull();
          expect((await stockRow(ingredientId))?.quantity).toBe(500);
          expect(await consumptionRows(entryId)).toHaveLength(0);
        }
      }
    });

    it('validation en cours, non encore enregistrée : la suppression attend, voit le repas validé et rend le stock', async () => {
      const { ingredientId, entryId } = await scenario({});

      // Une validation « en vol » : transaction ouverte qui a écrit le repas
      // validé, sa consommation et le stock débité, mais pas encore enregistrée.
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      let entered!: (pid: number) => void;
      const started = new Promise<number>((resolve) => {
        entered = resolve;
      });
      const inFlight = prisma.$transaction(
        async (tx) => {
          await tx.calendarEntry.update({
            where: { id: entryId },
            data: { done: true, validatedAt: new Date() },
          });
          await tx.calendarEntryConsumption.create({
            data: {
              calendarEntryId: entryId,
              ingredientId,
              quantity: 200,
              unit: 'G',
            },
          });
          await tx.stock.update({
            where: { userId_ingredientId: { userId: ownerId, ingredientId } },
            data: { quantity: 300 },
          });
          const [{ pid }] = await tx.$queryRaw<
            { pid: number }[]
          >`SELECT pg_backend_pid()::int AS pid`;
          entered(pid);
          await gate;
        },
        { timeout: 15000 },
      );
      const holderPid = await started;

      // Le contrôle d'appartenance voit encore un repas non validé : c'est la
      // suppression elle-même qui doit relire l'état une fois le verrou obtenu.
      const deletion = deleteMeal(entryId).then((res) => res);
      try {
        // On ne libère qu'une fois la suppression observée en attente du verrou
        // de ligne tenu par la validation : sans cela, elle pourrait finir avant
        // et le test ne passerait pas par la bascule vers le chemin complet.
        await waitForDeletionBlockedBy(holderPid);
      } finally {
        release();
      }
      await inFlight;
      const res = await deletion;

      expect(res.status).toBe(204);
      expect(await entryRow(entryId)).toBeNull();
      expect(await consumptionRows(entryId)).toHaveLength(0);
      expect((await stockRow(ingredientId))?.quantity).toBe(500);
    });

    it('suppression en cours, validation qui arrive ensuite : 404 propre, stock inchangé', async () => {
      const { ingredientId, entryId } = await scenario({});

      await deleteMeal(entryId).expect(204);
      const validation = await validateMeal(entryId, true);

      expect(validation.status).toBe(404);
      expect((await stockRow(ingredientId))?.quantity).toBe(500);
      expect(await consumptionRows(entryId)).toHaveLength(0);
    });
  });
});
