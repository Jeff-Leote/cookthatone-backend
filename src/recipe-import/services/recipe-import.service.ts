import {
  BadGatewayException,
  BadRequestException,
  GatewayTimeoutException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  UnprocessableEntityException,
} from '@nestjs/common';
import { IngredientsService } from '../../ingredients/services/ingredients.service';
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
import { SafeUrlFetcherService } from '../../url-fetcher/services/safe-url-fetcher.service';
import { ImportBusyException } from '../filters/import-busy.exception';
import type { ImportPreviewResponseDto } from '../dtos/import-preview-response.dto';
import { findJsonLdRecipe } from '../parsers/json-ld';
import { buildRecipeDraft } from '../parsers/recipe-draft';
import { IMPORT_MESSAGES } from '../recipe-import.messages';
import { ImportConcurrencyService } from './import-concurrency.service';
import { ImportQuotaService } from './import-quota.service';

/** Page téléchargée sans recette exploitable : traduite en 422 par le service. */
class NoRecipeError extends Error {
  constructor() {
    super('Aucune recette exploitable');
    this.name = 'NoRecipeError';
  }
}

function hostOf(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return '';
  }
}

@Injectable()
export class RecipeImportService {
  private readonly logger = new Logger(RecipeImportService.name);

  constructor(
    private readonly fetcher: SafeUrlFetcherService,
    private readonly ingredients: IngredientsService,
    private readonly quota: ImportQuotaService,
    private readonly concurrency: ImportConcurrencyService,
  ) {}

  /**
   * Lit la recette (JSON-LD `schema.org/Recipe`) d'une page et renvoie un
   * brouillon à relire. Aucune écriture : ni recette ni ingrédient n'est créé.
   */
  async preview(
    userId: string,
    url: string,
  ): Promise<ImportPreviewResponseDto> {
    const release = this.concurrency.tryAcquire();
    if (!release) throw new ImportBusyException();
    try {
      // Avant le téléchargement : chaque tentative valide compte.
      const quota = await this.quota.consume(userId);
      try {
        const page = await this.fetcher.fetch(url);
        const recipe = findJsonLdRecipe(page.html);
        if (!recipe) throw new NoRecipeError();
        // Le catalogue lu est celui de l'utilisateur du jeton, jamais un autre.
        const catalog = await this.ingredients.findAll(userId);
        const built = buildRecipeDraft(recipe, page.finalUrl, catalog);
        if (!built) throw new NoRecipeError();
        return { draft: built.draft, warnings: built.warnings, quota };
      } catch (error) {
        throw this.translate(error, hostOf(url));
      }
    } finally {
      release();
    }
  }

  // Messages fixes : jamais celui d'une erreur reçue, jamais de pile. Les
  // journaux ne gardent que le nom de l'erreur et l'hôte, pas l'adresse.
  private translate(error: unknown, host: string): HttpException {
    if (error instanceof HttpException) return error;
    const name = error instanceof Error ? error.name : 'ErreurInconnue';
    this.logger.warn(
      `Import échoué (${name})${host ? ` pour l'hôte ${host}` : ''}`,
    );

    if (error instanceof UrlInvalidError) {
      return new BadRequestException(IMPORT_MESSAGES.urlInvalid);
    }
    if (error instanceof UrlNotAllowedError) {
      return new BadRequestException(IMPORT_MESSAGES.urlNotAllowed);
    }
    if (error instanceof UrlUnsupportedContentError) {
      return new UnprocessableEntityException(
        IMPORT_MESSAGES.unsupportedContent,
      );
    }
    if (error instanceof UrlFetchTooLargeError) {
      return new UnprocessableEntityException(IMPORT_MESSAGES.tooLarge);
    }
    if (error instanceof NoRecipeError) {
      return new UnprocessableEntityException(IMPORT_MESSAGES.noRecipe);
    }
    if (error instanceof UrlFetchTimeoutError) {
      return new GatewayTimeoutException(IMPORT_MESSAGES.timeout);
    }
    if (
      error instanceof UrlFetchNetworkError ||
      error instanceof UrlFetchStatusError ||
      error instanceof UrlTooManyRedirectsError
    ) {
      return new BadGatewayException(IMPORT_MESSAGES.fetchFailed);
    }
    return new InternalServerErrorException(IMPORT_MESSAGES.unexpected);
  }
}
