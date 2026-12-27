import {
  Body,
  Controller,
  HttpCode,
  HttpStatus,
  Post,
  Req,
  UseFilters,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { JwtAuthGuard } from '../../auth/guards/jwt-auth.guard';
import type { AuthenticatedRequest } from '../../auth/interfaces/authenticated-request.interface';
import { ConfirmImportDto } from '../dtos/confirm-import.dto';
import {
  ConfirmImportResponse,
  ConfirmImportResponseDto,
} from '../dtos/confirm-import-response.dto';
import { ImportPreviewDto } from '../dtos/import-preview.dto';
import { ImportPreviewResponseDto } from '../dtos/import-preview-response.dto';
import { ImportBusyFilter } from '../filters/import-busy.filter';
import { RecipeImportConfirmService } from '../services/recipe-import-confirm.service';
import { RecipeImportService } from '../services/recipe-import.service';

// 5 aperçus par minute et par IP, en plus du quota de 10 par jour et par
// utilisateur : le quota ne protège pas contre une rafale.
const PREVIEW_THROTTLE = { default: { limit: 5, ttl: 60000 } };
// 10 confirmations par minute et par IP : pas de téléchargement ni de quota ici,
// mais chaque appel écrit en base.
const CONFIRM_THROTTLE = { default: { limit: 10, ttl: 60000 } };

@ApiTags('recipes')
@ApiBearerAuth()
@Controller('recipes/import')
@UseGuards(JwtAuthGuard)
@UseFilters(ImportBusyFilter)
export class RecipeImportController {
  constructor(
    private readonly importService: RecipeImportService,
    private readonly confirmService: RecipeImportConfirmService,
  ) {}

  @Post('preview')
  @HttpCode(HttpStatus.OK)
  @Throttle(PREVIEW_THROTTLE)
  @ApiOperation({
    summary: "Aperçu de l'import d'une recette depuis une adresse web",
    description:
      "Lit les données structurées (JSON-LD schema.org/Recipe) de la page et renvoie un brouillon à relire. N'enregistre rien. 10 imports par jour et par utilisateur ; chaque tentative valide compte.",
  })
  @ApiResponse({ status: 200, type: ImportPreviewResponseDto })
  @ApiResponse({
    status: 400,
    description: 'Adresse invalide ou non autorisée',
  })
  @ApiResponse({ status: 401, description: 'Jeton absent ou invalide' })
  @ApiResponse({
    status: 422,
    description:
      'Page sans recette exploitable, contenu non pris en charge ou trop volumineux',
  })
  @ApiResponse({
    status: 429,
    description:
      'Quota quotidien atteint (corps : quota { limit, remaining: 0 }) ou limite de débit',
  })
  @ApiResponse({
    status: 502,
    description: 'Le site distant a échoué ou a répondu par une erreur',
  })
  @ApiResponse({
    status: 503,
    description:
      'Service occupé (en-tête Retry-After) ou compteur de quota indisponible',
  })
  @ApiResponse({
    status: 504,
    description: 'Le site a mis trop de temps à répondre',
  })
  preview(
    @Req() req: AuthenticatedRequest,
    @Body() dto: ImportPreviewDto,
  ): Promise<ImportPreviewResponseDto> {
    return this.importService.preview(req.user.userId, dto.url);
  }

  @Post('confirm')
  @HttpCode(HttpStatus.CREATED)
  @Throttle(CONFIRM_THROTTLE)
  @ApiOperation({
    summary: "Enregistrer le brouillon relu d'une recette importée",
    description:
      "Crée les ingrédients manquants (nom avec majuscule initiale, casse et accents ignorés pour le rapprochement) puis la recette, en une seule transaction : en cas d'erreur, rien n'est enregistré. Chaque ligne désigne son ingrédient par ingredientId (existant) ou par name (à rapprocher ou à créer), jamais les deux. Corps de 64 Ko au plus.",
  })
  @ApiResponse({ status: 201, type: ConfirmImportResponseDto })
  @ApiResponse({
    status: 400,
    description:
      "Brouillon invalide, unité incompatible avec l'ingrédient, lignes en double avec des unités différentes",
  })
  @ApiResponse({ status: 401, description: 'Jeton absent ou invalide' })
  @ApiResponse({
    status: 403,
    description: "Ingrédient d'un autre utilisateur",
  })
  @ApiResponse({ status: 404, description: 'Ingrédient introuvable' })
  @ApiResponse({
    status: 409,
    description: 'Création simultanée du même ingrédient : réessaie',
  })
  @ApiResponse({ status: 413, description: 'Corps de plus de 64 Ko' })
  @ApiResponse({ status: 429, description: 'Limite de débit' })
  @ApiResponse({
    status: 503,
    description:
      'Trop de confirmations en cours ou base saturée (en-tête Retry-After)',
  })
  confirm(
    @Req() req: AuthenticatedRequest,
    @Body() dto: ConfirmImportDto,
  ): Promise<ConfirmImportResponse> {
    return this.confirmService.confirm(req.user.userId, dto);
  }
}
