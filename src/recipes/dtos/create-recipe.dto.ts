import { ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsInt,
  IsNotEmpty,
  IsOptional,
  IsPositive,
  IsString,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import {
  HTTP_URL_MAX_LENGTH,
  httpUrlMessage,
  IsHttpUrl,
} from '../../common/decorators/is-http-url.decorator';
import { Capitalize } from '../../common/decorators/capitalize.decorator';
import { Sanitize } from '../../common/decorators/sanitize.decorator';
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_INGREDIENTS,
  MAX_STEPS,
  MAX_TITLE_LENGTH,
} from '../../common/limits';
import { RecipeIngredientDto } from './recipe-ingredient.dto';
import { RecipeStepDto } from './recipe-step.dto';

export class CreateRecipeDto {
  @Sanitize()
  @Capitalize()
  @IsString({ message: 'Le titre doit être une chaîne de caractères' })
  @IsNotEmpty({ message: 'Le titre est requis' })
  @MaxLength(MAX_TITLE_LENGTH, {
    message: `Le titre ne peut pas dépasser ${MAX_TITLE_LENGTH} caractères`,
  })
  title: string;

  @IsOptional()
  @Sanitize()
  @IsString({ message: 'La description doit être une chaîne de caractères' })
  @MaxLength(MAX_DESCRIPTION_LENGTH, {
    message: `La description ne peut pas dépasser ${MAX_DESCRIPTION_LENGTH} caractères`,
  })
  description?: string;

  @IsOptional()
  @IsInt({ message: 'Le temps de préparation doit être un entier' })
  @Min(0, { message: 'Le temps de préparation ne peut pas être négatif' })
  prepTimeMin?: number;

  @IsOptional()
  @IsInt({ message: 'Le temps de cuisson doit être un entier' })
  @Min(0, { message: 'Le temps de cuisson ne peut pas être négatif' })
  cookTimeMin?: number;

  @IsOptional()
  @IsInt({ message: 'Le nombre de portions doit être un entier' })
  @IsPositive({ message: 'Le nombre de portions doit être positif' })
  servings?: number;

  // Pas de @Sanitize() : il réécrirait les « & » de l'adresse.
  @ApiPropertyOptional({
    description: "Adresse de la page d'origine de la recette (http ou https)",
    example: 'https://exemple.fr/recettes/tarte',
    maxLength: HTTP_URL_MAX_LENGTH,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsHttpUrl({ message: httpUrlMessage("L'adresse de la source") })
  sourceUrl?: string;

  @IsOptional()
  @IsArray({ message: 'Les ingrédients doivent être une liste' })
  @ArrayMaxSize(MAX_INGREDIENTS, {
    message: `La recette ne peut pas avoir plus de ${MAX_INGREDIENTS} ingrédients`,
  })
  @ValidateNested({ each: true })
  @Type(() => RecipeIngredientDto)
  ingredients?: RecipeIngredientDto[];

  @IsOptional()
  @IsArray({ message: 'Les étapes doivent être une liste' })
  @ArrayMaxSize(MAX_STEPS, {
    message: `La recette ne peut pas avoir plus de ${MAX_STEPS} étapes`,
  })
  @ValidateNested({ each: true })
  @Type(() => RecipeStepDto)
  steps?: RecipeStepDto[];
}
