import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, ValidateNested } from 'class-validator';
import { MAX_STEPS } from '../../common/limits';
import { RecipeStepDto } from './recipe-step.dto';

export class ReplaceRecipeStepsDto {
  @IsArray({ message: 'Les étapes doivent être une liste' })
  @ArrayMaxSize(MAX_STEPS, {
    message: `La recette ne peut pas avoir plus de ${MAX_STEPS} étapes`,
  })
  @ValidateNested({ each: true })
  @Type(() => RecipeStepDto)
  steps: RecipeStepDto[];
}
