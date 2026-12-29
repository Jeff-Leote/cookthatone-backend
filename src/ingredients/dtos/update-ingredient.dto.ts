import {
  IsEnum,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  Max,
  MaxLength,
} from 'class-validator';
import { Unit } from '@prisma/client';
import { Capitalize } from '../../common/decorators/capitalize.decorator';
import { Sanitize } from '../../common/decorators/sanitize.decorator';
import { MAX_INGREDIENT_NAME_LENGTH } from '../../common/limits';

export class UpdateIngredientDto {
  @IsOptional()
  @Sanitize()
  @Capitalize()
  @IsString({ message: 'Le nom doit être une chaîne de caractères' })
  @IsNotEmpty({ message: 'Le nom est requis' })
  @MaxLength(MAX_INGREDIENT_NAME_LENGTH, {
    message: `Le nom ne peut pas dépasser ${MAX_INGREDIENT_NAME_LENGTH} caractères`,
  })
  name?: string;

  @IsOptional()
  @IsEnum(Unit, { message: "L'unité par défaut n'est pas valide" })
  defaultUnit?: Unit;

  // Poids d'une cuillère à soupe (15 ml) en grammes : relie le poids au volume
  // pour cet ingrédient (farine ≈ 10 g).
  @IsOptional()
  @IsNumber(
    {},
    { message: "Le poids d'une cuillère à soupe doit être un nombre" },
  )
  @IsPositive({ message: "Le poids d'une cuillère à soupe doit être positif" })
  @Max(100, {
    message: "Le poids d'une cuillère à soupe doit rester sous 100 g",
  })
  gramsPerTablespoon?: number;
}
