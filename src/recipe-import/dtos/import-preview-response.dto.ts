import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Unit } from '@prisma/client';

export class ImportStepDto {
  @ApiProperty({ example: 1, description: "Rang de l'étape, à partir de 1" })
  stepOrder: number;

  @ApiProperty({ example: 'Préchauffer le four à 180 °C.' })
  instruction: string;
}

export class ImportIngredientLineDto {
  @ApiProperty({
    type: String,
    nullable: true,
    format: 'uuid',
    description:
      "Ingrédient du catalogue de l'utilisateur rapproché, ou null s'il reste à créer",
  })
  ingredientId: string | null;

  @ApiProperty({
    type: Number,
    nullable: true,
    example: 200,
    description: 'Quantité ; null quand la page n’en donne pas',
  })
  quantity: number | null;

  @ApiProperty({
    enum: Unit,
    enumName: 'Unit',
    description: 'Unité reconnue ; PIECE à défaut',
  })
  unit: Unit;

  @ApiProperty({
    example: 'Farine',
    description: "Nom de l'ingrédient (majuscule initiale, sans quantité)",
  })
  name: string;

  @ApiProperty({
    example: '200 g de farine',
    description: 'Ligne telle que lue dans la page, assainie',
  })
  rawText: string;

  @ApiProperty({
    description:
      "Vrai quand l'ingrédient n'existe pas encore dans le catalogue",
  })
  toCreate: boolean;

  @ApiProperty({
    description:
      "Vrai quand l'unité lue n'est pas convertible vers celle de l'ingrédient rapproché",
  })
  unitMismatch: boolean;
}

export class ImportDraftDto {
  @ApiProperty({ example: 'Tarte aux pommes' })
  title: string;

  @ApiPropertyOptional()
  description?: string;

  @ApiPropertyOptional({ example: 4 })
  servings?: number;

  @ApiPropertyOptional({ example: 20 })
  prepTimeMin?: number;

  @ApiPropertyOptional({ example: 45 })
  cookTimeMin?: number;

  @ApiPropertyOptional({ example: 'https://exemple.fr/recettes/tarte' })
  sourceUrl?: string;

  @ApiProperty({ type: [ImportIngredientLineDto] })
  ingredients: ImportIngredientLineDto[];

  @ApiProperty({ type: [ImportStepDto] })
  steps: ImportStepDto[];
}

export class ImportQuotaDto {
  @ApiProperty({ example: 10 })
  limit: number;

  @ApiProperty({ example: 9, description: "Imports restant aujourd'hui" })
  remaining: number;
}

export class ImportPreviewResponseDto {
  @ApiProperty({ type: ImportDraftDto })
  draft: ImportDraftDto;

  @ApiProperty({
    type: [String],
    description: 'Points à vérifier à la relecture',
  })
  warnings: string[];

  @ApiProperty({ type: ImportQuotaDto })
  quota: ImportQuotaDto;
}
