import { ApiProperty } from '@nestjs/swagger';
import {
  HTTP_URL_MAX_LENGTH,
  httpUrlMessage,
  IsHttpUrl,
} from '../../common/decorators/is-http-url.decorator';

export class ImportPreviewDto {
  // Pas de @Sanitize() : il réécrirait les « & » de l'adresse.
  @ApiProperty({
    description: 'Adresse de la page de recette à importer (http ou https)',
    example: 'https://exemple.fr/recettes/tarte-aux-pommes',
    maxLength: HTTP_URL_MAX_LENGTH,
  })
  @IsHttpUrl({ message: httpUrlMessage("L'adresse de la recette") })
  url: string;
}
