import { IsInt, IsNotEmpty, IsString, MaxLength, Min } from 'class-validator';
import { Sanitize } from '../../common/decorators/sanitize.decorator';
import { MAX_STEP_LENGTH } from '../../common/limits';

export class RecipeStepDto {
  @IsInt({ message: "L'ordre de l'étape doit être un entier" })
  @Min(1, { message: 'L’ordre de l’étape doit être d’au moins 1' })
  stepOrder: number;

  @Sanitize()
  @IsString({ message: "L'instruction doit être une chaîne de caractères" })
  @IsNotEmpty({ message: "L'instruction ne peut pas être vide" })
  @MaxLength(MAX_STEP_LENGTH, {
    message: `L'instruction ne peut pas dépasser ${MAX_STEP_LENGTH} caractères`,
  })
  instruction: string;
}
