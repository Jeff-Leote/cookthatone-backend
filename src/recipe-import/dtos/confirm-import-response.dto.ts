import { ApiProperty } from '@nestjs/swagger';
import type { Prisma } from '@prisma/client';

export class CreatedIngredientDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty({
    example: 'Lait',
    description: 'Nom enregistré (majuscule initiale)',
  })
  name: string;
}

/** Recette créée (même forme que `POST /recipes`) et ingrédients créés avec elle. */
export type ConfirmImportResponse = Prisma.RecipeGetPayload<{
  include: {
    recipeIngredients: { include: { ingredient: true } };
    steps: true;
  };
}> & { createdIngredients: CreatedIngredientDto[] };

// Décrit la réponse dans Swagger (la recette garde la forme de `POST /recipes`).
export class ConfirmImportResponseDto {
  @ApiProperty({ format: 'uuid' })
  id: string;

  @ApiProperty()
  title: string;

  @ApiProperty({ type: String, nullable: true })
  sourceUrl: string | null;

  @ApiProperty({
    description:
      'Lignes de la recette, chacune avec son ingrédient ({ id, ingredientId, quantity, unit, ingredient })',
    type: 'array',
    items: { type: 'object' },
  })
  recipeIngredients: object[];

  @ApiProperty({
    description: 'Étapes triées par stepOrder ({ id, stepOrder, instruction })',
    type: 'array',
    items: { type: 'object' },
  })
  steps: object[];

  @ApiProperty({
    type: [CreatedIngredientDto],
    description:
      'Ingrédients créés par cette confirmation (vide si tous existaient déjà)',
  })
  createdIngredients: CreatedIngredientDto[];
}
