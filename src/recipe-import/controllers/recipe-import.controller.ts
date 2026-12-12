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
import { ImportPreviewDto } from '../dtos/import-preview.dto';
import { ImportPreviewResponseDto } from '../dtos/import-preview-response.dto';
import { ImportBusyFilter } from '../filters/import-busy.filter';
import { RecipeImportService } from '../services/recipe-import.service';

// 5 aperçus par minute et par IP, en plus du quota de 10 par jour et par
// utilisateur : le quota ne protège pas contre une rafale.
const PREVIEW_THROTTLE = { default: { limit: 5, ttl: 60000 } };

@ApiTags('recipes')
@ApiBearerAuth()
@Controller('recipes/import')
@UseGuards(JwtAuthGuard)
@UseFilters(ImportBusyFilter)
export class RecipeImportController {
  constructor(private readonly importService: RecipeImportService) {}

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
}
