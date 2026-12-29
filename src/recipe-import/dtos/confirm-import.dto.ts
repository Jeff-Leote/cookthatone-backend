import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Unit } from '@prisma/client';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsEnum,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsPositive,
  IsString,
  isUUID,
  Max,
  MaxLength,
  Min,
  Validate,
  ValidateIf,
  ValidateNested,
  ValidationArguments,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { Capitalize } from '../../common/decorators/capitalize.decorator';
import {
  HTTP_URL_MAX_LENGTH,
  httpUrlMessage,
  IsHttpUrl,
} from '../../common/decorators/is-http-url.decorator';
import { Sanitize } from '../../common/decorators/sanitize.decorator';
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_INGREDIENT_NAME_LENGTH,
  MAX_STEP_LENGTH,
  MAX_TITLE_LENGTH,
} from '../../common/limits';
import {
  MAX_INGREDIENTS,
  MAX_QUANTITY,
  MAX_STEPS,
} from '../recipe-import.constants';

// Bornes des durées et des portions : celles que l'aperçu applique déjà.
const MAX_MINUTES = 60 * 24 * 30;
const MAX_SERVINGS = 500;

export const INGREDIENT_REFERENCE_MESSAGES = {
  both: 'Chaque ingrédient doit avoir soit un identifiant (ingrédient existant), soit un nom (ingrédient à créer), pas les deux',
  neither:
    'Chaque ingrédient doit avoir un identifiant (ingrédient existant) ou un nom (ingrédient à créer)',
  invalidId: "L'identifiant de l'ingrédient n'est pas valide",
} as const;

interface IngredientReference {
  ingredientId?: unknown;
  name?: unknown;
}

// `null` vaut « absent » : l'aperçu renvoie `ingredientId: null` pour un
// ingrédient à créer.
const isPresent = (value: unknown) => value !== undefined && value !== null;

// Porté par `ingredientId` sans `@IsOptional` : la règle doit aussi s'appliquer
// quand le champ est absent (ni identifiant ni nom).
@ValidatorConstraint({ name: 'ingredientReference', async: false })
class IngredientReferenceConstraint implements ValidatorConstraintInterface {
  validate(value: unknown, args: ValidationArguments): boolean {
    const line = args.object as IngredientReference;
    const hasId = isPresent(value);
    const hasName = isPresent(line.name);
    if (hasId === hasName) return false;
    return hasId ? isUUID(value, '4') : true;
  }

  defaultMessage(args: ValidationArguments): string {
    const line = args.object as IngredientReference;
    if (!isPresent(args.value)) return INGREDIENT_REFERENCE_MESSAGES.neither;
    return isPresent(line.name)
      ? INGREDIENT_REFERENCE_MESSAGES.both
      : INGREDIENT_REFERENCE_MESSAGES.invalidId;
  }
}

export class ConfirmImportIngredientDto {
  @ApiPropertyOptional({
    format: 'uuid',
    description:
      "Ingrédient existant du catalogue de l'utilisateur. Exclusif avec `name`.",
  })
  @Validate(IngredientReferenceConstraint)
  ingredientId?: string;

  // `@ValidateIf` : un nom absent ou `null` (ingrédient désigné par son
  // identifiant) n'est pas contrôlé, mais une chaîne vide est refusée.
  @ApiPropertyOptional({
    maxLength: MAX_INGREDIENT_NAME_LENGTH,
    description:
      'Ingrédient à rapprocher du catalogue (casse et accents ignorés) ou à créer. Exclusif avec `ingredientId`.',
  })
  @ValidateIf((line: IngredientReference) => isPresent(line.name))
  @Sanitize()
  @Capitalize()
  @IsString({ message: 'Le nom doit être une chaîne de caractères' })
  @IsNotEmpty({ message: 'Le nom est requis' })
  @MaxLength(MAX_INGREDIENT_NAME_LENGTH, {
    message: `Le nom ne peut pas dépasser ${MAX_INGREDIENT_NAME_LENGTH} caractères`,
  })
  name?: string;

  @ApiProperty({
    example: 200,
    maximum: MAX_QUANTITY,
    description: `Quantité, strictement positive, au plus ${MAX_QUANTITY}`,
  })
  @IsNumber({}, { message: 'La quantité doit être un nombre' })
  @IsPositive({ message: 'La quantité doit être positive' })
  @Max(MAX_QUANTITY, {
    message: `La quantité ne peut pas dépasser ${MAX_QUANTITY}`,
  })
  quantity: number;

  @ApiProperty({ enum: Unit, enumName: 'Unit' })
  @IsEnum(Unit, { message: "L'unité n'est pas valide" })
  unit: Unit;
}

export class ConfirmImportStepDto {
  @ApiProperty({ example: 1, description: "Rang de l'étape, à partir de 1" })
  @IsInt({ message: "L'ordre de l'étape doit être un entier" })
  @Min(1, { message: 'L’ordre de l’étape doit être d’au moins 1' })
  @Max(MAX_STEPS, {
    message: `L’ordre de l’étape ne peut pas dépasser ${MAX_STEPS}`,
  })
  stepOrder: number;

  @ApiProperty({ maxLength: MAX_STEP_LENGTH })
  @Sanitize()
  @IsString({ message: "L'instruction doit être une chaîne de caractères" })
  @IsNotEmpty({ message: "L'instruction ne peut pas être vide" })
  @MaxLength(MAX_STEP_LENGTH, {
    message: `L'instruction ne peut pas dépasser ${MAX_STEP_LENGTH} caractères`,
  })
  instruction: string;
}

// Brouillon relu par l'utilisateur. Les champs propres à l'aperçu (`rawText`,
// `toCreate`, `unitMismatch`) sont retirés par `whitelist: true`.
export class ConfirmImportDto {
  @ApiProperty({ maxLength: MAX_TITLE_LENGTH })
  @Sanitize()
  @Capitalize()
  @IsString({ message: 'Le titre doit être une chaîne de caractères' })
  @IsNotEmpty({ message: 'Le titre est requis' })
  @MaxLength(MAX_TITLE_LENGTH, {
    message: `Le titre ne peut pas dépasser ${MAX_TITLE_LENGTH} caractères`,
  })
  title: string;

  @ApiPropertyOptional({ maxLength: MAX_DESCRIPTION_LENGTH })
  @ValidateIf((_, value) => value !== undefined)
  @Sanitize()
  @IsString({ message: 'La description doit être une chaîne de caractères' })
  @MaxLength(MAX_DESCRIPTION_LENGTH, {
    message: `La description ne peut pas dépasser ${MAX_DESCRIPTION_LENGTH} caractères`,
  })
  description?: string;

  @ApiPropertyOptional({ example: 4, maximum: MAX_SERVINGS })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt({ message: 'Le nombre de portions doit être un entier' })
  @Min(1, { message: 'Le nombre de portions doit être positif' })
  @Max(MAX_SERVINGS, {
    message: `Le nombre de portions ne peut pas dépasser ${MAX_SERVINGS}`,
  })
  servings?: number;

  @ApiPropertyOptional({ example: 20, maximum: MAX_MINUTES })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt({ message: 'Le temps de préparation doit être un entier' })
  @Min(0, { message: 'Le temps de préparation ne peut pas être négatif' })
  @Max(MAX_MINUTES, {
    message: 'Le temps de préparation ne peut pas dépasser 30 jours',
  })
  prepTimeMin?: number;

  @ApiPropertyOptional({ example: 45, maximum: MAX_MINUTES })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt({ message: 'Le temps de cuisson doit être un entier' })
  @Min(0, { message: 'Le temps de cuisson ne peut pas être négatif' })
  @Max(MAX_MINUTES, {
    message: 'Le temps de cuisson ne peut pas dépasser 30 jours',
  })
  cookTimeMin?: number;

  // Pas de @Sanitize() : il réécrirait les « & » de l'adresse. Le client ne
  // fait pas foi : l'adresse est revalidée ici même si l'aperçu l'a déjà lue.
  @ApiPropertyOptional({
    example: 'https://exemple.fr/recettes/tarte',
    maxLength: HTTP_URL_MAX_LENGTH,
  })
  @ValidateIf((_, value) => value !== undefined)
  @IsHttpUrl({ message: httpUrlMessage("L'adresse de la source") })
  sourceUrl?: string;

  @ApiProperty({ type: [ConfirmImportIngredientDto] })
  @IsArray({ message: 'Les ingrédients doivent être une liste' })
  @ArrayMinSize(1, { message: 'La recette doit avoir au moins un ingrédient' })
  @ArrayMaxSize(MAX_INGREDIENTS, {
    message: `La recette ne peut pas avoir plus de ${MAX_INGREDIENTS} ingrédients`,
  })
  @ValidateNested({ each: true })
  @Type(() => ConfirmImportIngredientDto)
  ingredients: ConfirmImportIngredientDto[];

  @ApiPropertyOptional({ type: [ConfirmImportStepDto] })
  @IsOptional()
  @IsArray({ message: 'Les étapes doivent être une liste' })
  @ArrayMaxSize(MAX_STEPS, {
    message: `La recette ne peut pas avoir plus de ${MAX_STEPS} étapes`,
  })
  @ValidateNested({ each: true })
  @Type(() => ConfirmImportStepDto)
  steps?: ConfirmImportStepDto[];
}
