import {
  BadGatewayException,
  BadRequestException,
  GatewayTimeoutException,
  HttpException,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Unit } from '@prisma/client';
import { IngredientsService } from '../../ingredients/services/ingredients.service';
import { UserWriteQueue } from '../../common/user-write-queue';
import type { PrismaService } from '../../prisma/services/prisma.service';
import {
  UrlFetchNetworkError,
  UrlFetchStatusError,
  UrlFetchTimeoutError,
  UrlFetchTooLargeError,
  UrlInvalidError,
  UrlNotAllowedError,
  UrlTooManyRedirectsError,
  UrlUnsupportedContentError,
} from '../../url-fetcher/errors/url-fetcher.errors';
import type {
  FetchedPage,
  SafeUrlFetcherService,
} from '../../url-fetcher/services/safe-url-fetcher.service';
import { ImportBusyException } from '../filters/import-busy.exception';
import { ImportConcurrencyService } from './import-concurrency.service';
import type { ImportQuotaService } from './import-quota.service';
import { RecipeImportService } from './recipe-import.service';

const USER_ID = 'user-1';
const URL_WITH_TOKEN = 'https://recettes.exemple.fr/tarte?token=SECRET123';
const FINAL_URL = 'https://recettes.exemple.fr/tarte-finale?jeton=FINAL456';

const RECIPE_HTML = `<html><head><script type="application/ld+json">${JSON.stringify(
  {
    '@type': 'Recipe',
    name: 'tarte',
    recipeIngredient: ['200 g de farine', '2 œufs'],
    recipeInstructions: ['Cuire'],
  },
)}</script></head></html>`;

function page(html: string): FetchedPage {
  return { finalUrl: FINAL_URL, contentType: 'text/html', html };
}

function setup() {
  const prisma = {
    ingredient: {
      findMany: jest.fn().mockResolvedValue([
        {
          id: 'ing-farine',
          userId: USER_ID,
          name: 'Farine',
          defaultUnit: Unit.G,
          gramsPerTablespoon: null,
        },
      ]),
      create: jest.fn(),
      createMany: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(),
      upsert: jest.fn(),
      delete: jest.fn(),
      deleteMany: jest.fn(),
    },
    recipe: { create: jest.fn(), update: jest.fn(), delete: jest.fn() },
    $transaction: jest.fn(),
  };
  const fetcher = { fetch: jest.fn().mockResolvedValue(page(RECIPE_HTML)) };
  const quota = {
    consume: jest.fn().mockResolvedValue({ limit: 10, remaining: 9 }),
  };
  const concurrency = new ImportConcurrencyService();
  const service = new RecipeImportService(
    fetcher as unknown as SafeUrlFetcherService,
    new IngredientsService(
      prisma as unknown as PrismaService,
      new UserWriteQueue(),
    ),
    quota as unknown as ImportQuotaService,
    concurrency,
  );
  return { service, prisma, fetcher, quota, concurrency };
}

// Texte de tous les journaux reçus par les espions, pour chercher une fuite.
function loggedText(...spies: jest.SpyInstance[]): string {
  return spies
    .flatMap((spy) => spy.mock.calls as unknown[][])
    .map((call) => call.map(String).join(' '))
    .join('\n');
}

async function failure(promise: Promise<unknown>): Promise<HttpException> {
  try {
    await promise;
  } catch (error) {
    return error as HttpException;
  }
  throw new Error('une exception était attendue');
}

describe('RecipeImportService.preview', () => {
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;

  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  describe('cas nominal', () => {
    it('renvoie le brouillon, les avertissements et le quota', async () => {
      const { service } = setup();

      const result = await service.preview(USER_ID, URL_WITH_TOKEN);

      expect(result.quota).toEqual({ limit: 10, remaining: 9 });
      expect(result.draft.title).toBe('Tarte');
      expect(result.draft.sourceUrl).toBe(FINAL_URL);
      expect(result.draft.ingredients).toEqual([
        expect.objectContaining({
          name: 'Farine',
          ingredientId: 'ing-farine',
          toCreate: false,
        }),
        expect.objectContaining({
          name: 'Œufs',
          ingredientId: null,
          toCreate: true,
        }),
      ]);
      expect(result.warnings).toEqual([]);
    });

    it('lit seulement le catalogue de l’utilisateur du jeton', async () => {
      const { service, prisma } = setup();

      await service.preview(USER_ID, URL_WITH_TOKEN);

      expect(prisma.ingredient.findMany).toHaveBeenCalledTimes(1);
      expect(prisma.ingredient.findMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { userId: USER_ID } }),
      );
    });

    it('télécharge l’adresse reçue', async () => {
      const { service, fetcher } = setup();
      await service.preview(USER_ID, URL_WITH_TOKEN);
      expect(fetcher.fetch).toHaveBeenCalledWith(URL_WITH_TOKEN);
    });
  });

  describe('aucune écriture', () => {
    it('n’appelle aucune méthode d’écriture de Prisma', async () => {
      const { service, prisma } = setup();

      await service.preview(USER_ID, URL_WITH_TOKEN);

      for (const method of [
        'create',
        'createMany',
        'update',
        'updateMany',
        'upsert',
        'delete',
        'deleteMany',
      ] as const) {
        expect(prisma.ingredient[method]).not.toHaveBeenCalled();
      }
      expect(prisma.recipe.create).not.toHaveBeenCalled();
      expect(prisma.recipe.update).not.toHaveBeenCalled();
      expect(prisma.recipe.delete).not.toHaveBeenCalled();
      expect(prisma.$transaction).not.toHaveBeenCalled();
    });

    it('n’écrit rien non plus quand un ingrédient est à créer ni quand la page échoue', async () => {
      const { service, prisma, fetcher } = setup();
      await service.preview(USER_ID, URL_WITH_TOKEN);
      fetcher.fetch.mockResolvedValue(page('<html></html>'));
      await failure(service.preview(USER_ID, URL_WITH_TOKEN));

      expect(prisma.ingredient.create).not.toHaveBeenCalled();
      expect(prisma.ingredient.createMany).not.toHaveBeenCalled();
    });
  });

  describe('quota', () => {
    it('compte l’import avant le téléchargement', async () => {
      const { service, fetcher, quota } = setup();

      await service.preview(USER_ID, URL_WITH_TOKEN);

      expect(quota.consume).toHaveBeenCalledWith(USER_ID);
      expect(quota.consume.mock.invocationCallOrder[0]).toBeLessThan(
        fetcher.fetch.mock.invocationCallOrder[0],
      );
    });

    it('compte une tentative même quand le téléchargement échoue', async () => {
      const { service, fetcher, quota } = setup();
      fetcher.fetch.mockRejectedValue(new UrlFetchNetworkError());

      await failure(service.preview(USER_ID, URL_WITH_TOKEN));

      expect(quota.consume).toHaveBeenCalledTimes(1);
    });

    it('propage le 429 sans télécharger ni lire le catalogue', async () => {
      const { service, fetcher, quota, prisma } = setup();
      quota.consume.mockRejectedValue(
        new HttpException({ statusCode: 429, quota: { remaining: 0 } }, 429),
      );

      const thrown = await failure(service.preview(USER_ID, URL_WITH_TOKEN));

      expect(thrown.getStatus()).toBe(429);
      expect(thrown.getResponse()).toMatchObject({ quota: { remaining: 0 } });
      expect(fetcher.fetch).not.toHaveBeenCalled();
      expect(prisma.ingredient.findMany).not.toHaveBeenCalled();
    });

    it('propage le 503 de Redis indisponible sans télécharger', async () => {
      const { service, fetcher, quota } = setup();
      quota.consume.mockRejectedValue(new ServiceUnavailableException('x'));

      const thrown = await failure(service.preview(USER_ID, URL_WITH_TOKEN));

      expect(thrown.getStatus()).toBe(503);
      expect(fetcher.fetch).not.toHaveBeenCalled();
    });
  });

  describe('plafond de requêtes simultanées', () => {
    function deferredFetch(fetcher: { fetch: jest.Mock }) {
      const resolvers: Array<(value: FetchedPage) => void> = [];
      fetcher.fetch.mockImplementation(
        () =>
          new Promise<FetchedPage>((resolve) => {
            resolvers.push(resolve);
          }),
      );
      return resolvers;
    }

    it('refuse la 4e demande simultanée en 503 avec Retry-After, sans compter le quota', async () => {
      const { service, fetcher, quota } = setup();
      const resolvers = deferredFetch(fetcher);

      const running = [1, 2, 3].map(() =>
        service.preview(USER_ID, URL_WITH_TOKEN),
      );
      await new Promise((resolve) => setImmediate(resolve));
      expect(resolvers).toHaveLength(3);

      const refused = await failure(service.preview(USER_ID, URL_WITH_TOKEN));
      expect(refused).toBeInstanceOf(ImportBusyException);
      expect(refused.getStatus()).toBe(503);
      expect(refused.getResponse()).toMatchObject({
        message: 'Le service est occupé, réessaie dans un instant',
      });
      expect((refused as ImportBusyException).retryAfterSeconds).toBe(2);
      expect(quota.consume).toHaveBeenCalledTimes(3);

      resolvers.forEach((resolve) => resolve(page(RECIPE_HTML)));
      await Promise.all(running);
    });

    it('libère la place après un succès', async () => {
      const { service, fetcher } = setup();
      const resolvers = deferredFetch(fetcher);
      const running = [1, 2, 3].map(() =>
        service.preview(USER_ID, URL_WITH_TOKEN),
      );
      await new Promise((resolve) => setImmediate(resolve));
      resolvers[0](page(RECIPE_HTML));
      await running[0];

      fetcher.fetch.mockResolvedValue(page(RECIPE_HTML));
      await expect(
        service.preview(USER_ID, URL_WITH_TOKEN),
      ).resolves.toBeDefined();

      resolvers[1](page(RECIPE_HTML));
      resolvers[2](page(RECIPE_HTML));
      await Promise.all(running);
    });

    it.each([
      [
        'une erreur du récupérateur',
        (ctx: ReturnType<typeof setup>) =>
          ctx.fetcher.fetch.mockRejectedValue(new UrlFetchTimeoutError()),
      ],
      [
        'une erreur inconnue',
        (ctx: ReturnType<typeof setup>) =>
          ctx.fetcher.fetch.mockRejectedValue(new Error('boum')),
      ],
      [
        'une page sans recette',
        (ctx: ReturnType<typeof setup>) =>
          ctx.fetcher.fetch.mockResolvedValue(page('<html></html>')),
      ],
      [
        'un quota dépassé',
        (ctx: ReturnType<typeof setup>) =>
          ctx.quota.consume.mockRejectedValue(new HttpException('x', 429)),
      ],
      [
        'une erreur de base de données',
        (ctx: ReturnType<typeof setup>) =>
          ctx.prisma.ingredient.findMany.mockRejectedValue(new Error('db')),
      ],
    ])('libère toujours la place après %s', async (_label, arrange) => {
      const ctx = setup();
      arrange(ctx);

      // Quatre échecs de suite : une place perdue ferait répondre « occupé » dès le 4e.
      for (let i = 0; i < 4; i++) {
        const thrown = await failure(
          ctx.service.preview(USER_ID, URL_WITH_TOKEN),
        );
        expect(thrown).not.toBeInstanceOf(ImportBusyException);
      }
    });
  });

  describe('traduction des erreurs du récupérateur', () => {
    it.each([
      [
        'UrlInvalidError',
        () => new UrlInvalidError(),
        BadRequestException,
        400,
        "Cette adresse n'est pas valide",
      ],
      [
        'UrlNotAllowedError',
        () => new UrlNotAllowedError(),
        BadRequestException,
        400,
        "Cette adresse n'est pas autorisée",
      ],
      [
        'UrlUnsupportedContentError',
        () => new UrlUnsupportedContentError(),
        UnprocessableEntityException,
        422,
        'Cette adresse ne mène pas à une page web exploitable',
      ],
      [
        'UrlFetchTooLargeError',
        () => new UrlFetchTooLargeError(),
        UnprocessableEntityException,
        422,
        'La page est trop volumineuse pour être importée',
      ],
      [
        'UrlFetchTimeoutError',
        () => new UrlFetchTimeoutError(),
        GatewayTimeoutException,
        504,
        'Le site a mis trop de temps à répondre',
      ],
      [
        'UrlFetchNetworkError',
        () => new UrlFetchNetworkError(),
        BadGatewayException,
        502,
        'Impossible de récupérer la page à cette adresse',
      ],
      [
        'UrlFetchStatusError',
        () => new UrlFetchStatusError(),
        BadGatewayException,
        502,
        'Impossible de récupérer la page à cette adresse',
      ],
      [
        'UrlTooManyRedirectsError',
        () => new UrlTooManyRedirectsError(),
        BadGatewayException,
        502,
        'Impossible de récupérer la page à cette adresse',
      ],
    ])(
      '%s donne %i avec un message français fixe',
      async (_name, make, type, status, message) => {
        const { service, fetcher } = setup();
        fetcher.fetch.mockRejectedValue(make());

        const thrown = await failure(service.preview(USER_ID, URL_WITH_TOKEN));

        expect(thrown).toBeInstanceOf(type);
        expect(thrown.getStatus()).toBe(status);
        expect(thrown.message).toBe(message);
      },
    );

    it('traduit une page sans JSON-LD en 422 « sans recette exploitable »', async () => {
      const { service, fetcher } = setup();
      fetcher.fetch.mockResolvedValue(page('<html><body>texte</body></html>'));

      const thrown = await failure(service.preview(USER_ID, URL_WITH_TOKEN));

      expect(thrown.getStatus()).toBe(422);
      expect(thrown.message).toBe(
        'Cette page ne contient pas de recette exploitable',
      );
    });

    it('traduit une recette vide (ni ingrédient ni étape) en 422', async () => {
      const { service, fetcher } = setup();
      fetcher.fetch.mockResolvedValue(
        page(
          '<script type="application/ld+json">{"@type":"Recipe","name":"Vide"}</script>',
        ),
      );

      const thrown = await failure(service.preview(USER_ID, URL_WITH_TOKEN));

      expect(thrown.getStatus()).toBe(422);
    });

    it('traduit une erreur inconnue en 500 générique, sans son message', async () => {
      const { service, fetcher } = setup();
      fetcher.fetch.mockRejectedValue(
        new Error('connexion à postgres://admin:motdepasse@db échouée'),
      );

      const thrown = await failure(service.preview(USER_ID, URL_WITH_TOKEN));

      expect(thrown).toBeInstanceOf(InternalServerErrorException);
      expect(thrown.message).toBe(
        "Une erreur est survenue pendant l'import de la recette",
      );
      expect(JSON.stringify(thrown.getResponse())).not.toContain('postgres');
    });

    it('traduit une erreur de base en 500 générique', async () => {
      const { service, prisma } = setup();
      prisma.ingredient.findMany.mockRejectedValue(
        new Error('relation absente'),
      );

      const thrown = await failure(service.preview(USER_ID, URL_WITH_TOKEN));

      expect(thrown.getStatus()).toBe(500);
      expect(JSON.stringify(thrown.getResponse())).not.toContain('relation');
    });

    it('traduit une valeur levée qui n’est pas une erreur', async () => {
      const { service, fetcher } = setup();
      fetcher.fetch.mockRejectedValue('texte brut');

      const thrown = await failure(service.preview(USER_ID, URL_WITH_TOKEN));

      expect(thrown.getStatus()).toBe(500);
    });
  });

  describe('journaux', () => {
    it('ne garde que le nom de l’erreur et l’hôte, jamais l’adresse ni finalUrl', async () => {
      const { service, fetcher } = setup();
      fetcher.fetch.mockRejectedValue(new UrlFetchStatusError());

      await failure(service.preview(USER_ID, URL_WITH_TOKEN));

      const logged = loggedText(warn);
      expect(logged).toContain('UrlFetchStatusError');
      expect(logged).toContain('recettes.exemple.fr');
      expect(logged).not.toContain('SECRET123');
      expect(logged).not.toContain('token=');
      expect(logged).not.toContain('https://');
      expect(logged).not.toContain('/tarte');
    });

    it('ne journalise ni le message ni la pile d’une erreur inconnue', async () => {
      const { service, fetcher } = setup();
      fetcher.fetch.mockRejectedValue(
        new Error(`échec sur ${URL_WITH_TOKEN} mot de passe hunter2`),
      );

      await failure(service.preview(USER_ID, URL_WITH_TOKEN));

      const logged = loggedText(warn, error);
      expect(logged).toContain('Error');
      expect(logged).not.toContain('hunter2');
      expect(logged).not.toContain('SECRET123');
      expect(logged).not.toContain('at ');
    });

    it('n’écrit pas finalUrl pour une page sans recette', async () => {
      const { service, fetcher } = setup();
      fetcher.fetch.mockResolvedValue(page('<html></html>'));

      await failure(service.preview(USER_ID, URL_WITH_TOKEN));

      const logged = loggedText(warn);
      expect(logged).toContain('NoRecipeError');
      expect(logged).not.toContain('FINAL456');
      expect(logged).not.toContain('tarte-finale');
    });
  });
});
