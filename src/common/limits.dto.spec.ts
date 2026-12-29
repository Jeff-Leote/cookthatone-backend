import { plainToInstance } from 'class-transformer';
import { validate, ValidationError } from 'class-validator';
import { CreateIngredientDto } from '../ingredients/dtos/create-ingredient.dto';
import { ConfirmImportDto } from '../recipe-import/dtos/confirm-import.dto';
import { CreateRecipeDto } from '../recipes/dtos/create-recipe.dto';
import { RecipeStepDto } from '../recipes/dtos/recipe-step.dto';
import { ReplaceRecipeStepsDto } from '../recipes/dtos/replace-recipe-steps.dto';
import { UpdateRecipeDto } from '../recipes/dtos/update-recipe.dto';
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_INGREDIENT_NAME_LENGTH,
  MAX_STEP_LENGTH,
  MAX_TITLE_LENGTH,
} from './limits';

// Bornes de longueur des textes libres (#133) : la saisie manuelle et l'import
// partagent les mêmes valeurs et les mêmes messages.
const MESSAGES = {
  title: 'Le titre ne peut pas dépasser 200 caractères',
  description: 'La description ne peut pas dépasser 2000 caractères',
  instruction: "L'instruction ne peut pas dépasser 2000 caractères",
  name: 'Le nom ne peut pas dépasser 120 caractères',
};

const text = (length: number) => 'a'.repeat(length);

async function messagesOf(object: object): Promise<string[]> {
  const out: string[] = [];
  const walk = (list: ValidationError[]) => {
    for (const error of list) {
      out.push(...Object.values(error.constraints ?? {}));
      walk(error.children ?? []);
    }
  };
  walk(await validate(object));
  return out;
}

describe('Valeurs des bornes (#133)', () => {
  it('reprend les valeurs du ticket', () => {
    expect(MAX_TITLE_LENGTH).toBe(200);
    expect(MAX_DESCRIPTION_LENGTH).toBe(2000);
    expect(MAX_STEP_LENGTH).toBe(2000);
    expect(MAX_INGREDIENT_NAME_LENGTH).toBe(120);
  });
});

describe('Titre de recette', () => {
  it.each([
    ['CreateRecipeDto', CreateRecipeDto],
    ['UpdateRecipeDto', UpdateRecipeDto],
  ] as const)('%s : accepte 200 caractères', async (_nom, Dto) => {
    const dto = plainToInstance(Dto, { title: text(MAX_TITLE_LENGTH) });
    expect(await messagesOf(dto)).toEqual([]);
  });

  it.each([
    ['CreateRecipeDto', CreateRecipeDto],
    ['UpdateRecipeDto', UpdateRecipeDto],
  ] as const)('%s : refuse 201 caractères en français', async (_nom, Dto) => {
    const dto = plainToInstance(Dto, { title: text(MAX_TITLE_LENGTH + 1) });
    expect(await messagesOf(dto)).toEqual([MESSAGES.title]);
  });

  it('contrôle la longueur de la valeur nettoyée, pas de la valeur reçue', async () => {
    // 200 caractères utiles entourés de balisage et d'espaces : valide.
    const ok = plainToInstance(CreateRecipeDto, {
      title: `  <b>${text(MAX_TITLE_LENGTH)}</b>  `,
    });
    expect(ok.title).toHaveLength(MAX_TITLE_LENGTH);
    expect(await messagesOf(ok)).toEqual([]);

    // 201 caractères utiles : refusé même si le balisage est retiré.
    const tooLong = plainToInstance(CreateRecipeDto, {
      title: `<i>${text(MAX_TITLE_LENGTH + 1)}</i>`,
    });
    expect(await messagesOf(tooLong)).toEqual([MESSAGES.title]);
  });

  it('compte les caractères et non les octets (accents)', async () => {
    const dto = plainToInstance(CreateRecipeDto, {
      title: 'é'.repeat(MAX_TITLE_LENGTH),
    });
    expect(await messagesOf(dto)).toEqual([]);
  });
});

describe('Description de recette', () => {
  it.each([
    ['CreateRecipeDto', CreateRecipeDto],
    ['UpdateRecipeDto', UpdateRecipeDto],
  ] as const)('%s : accepte 2000 caractères', async (_nom, Dto) => {
    const dto = plainToInstance(Dto, {
      title: 'Tarte',
      description: text(MAX_DESCRIPTION_LENGTH),
    });
    expect(await messagesOf(dto)).toEqual([]);
  });

  it.each([
    ['CreateRecipeDto', CreateRecipeDto],
    ['UpdateRecipeDto', UpdateRecipeDto],
  ] as const)('%s : refuse 2001 caractères en français', async (_nom, Dto) => {
    const dto = plainToInstance(Dto, {
      title: 'Tarte',
      description: text(MAX_DESCRIPTION_LENGTH + 1),
    });
    expect(await messagesOf(dto)).toEqual([MESSAGES.description]);
  });

  it('laisse une description absente absente', async () => {
    const dto = plainToInstance(CreateRecipeDto, { title: 'Tarte' });
    expect(await messagesOf(dto)).toEqual([]);
  });
});

describe('Instruction d’étape', () => {
  it('RecipeStepDto : accepte 2000 caractères', async () => {
    const dto = plainToInstance(RecipeStepDto, {
      stepOrder: 1,
      instruction: text(MAX_STEP_LENGTH),
    });
    expect(await messagesOf(dto)).toEqual([]);
  });

  it('RecipeStepDto : refuse 2001 caractères en français', async () => {
    const dto = plainToInstance(RecipeStepDto, {
      stepOrder: 1,
      instruction: text(MAX_STEP_LENGTH + 1),
    });
    expect(await messagesOf(dto)).toEqual([MESSAGES.instruction]);
  });

  it('refuse l’étape trop longue d’une création de recette', async () => {
    const dto = plainToInstance(CreateRecipeDto, {
      title: 'Tarte',
      steps: [{ stepOrder: 1, instruction: text(MAX_STEP_LENGTH + 1) }],
    });
    expect(await messagesOf(dto)).toEqual([MESSAGES.instruction]);
  });

  it('refuse l’étape trop longue d’un remplacement des étapes', async () => {
    const dto = plainToInstance(ReplaceRecipeStepsDto, {
      steps: [
        { stepOrder: 1, instruction: text(MAX_STEP_LENGTH) },
        { stepOrder: 2, instruction: text(MAX_STEP_LENGTH + 1) },
      ],
    });
    expect(await messagesOf(dto)).toEqual([MESSAGES.instruction]);
  });
});

describe('Nom d’ingrédient', () => {
  const body = (name: string) => ({ name, defaultUnit: 'G' });

  it('CreateIngredientDto : accepte 120 caractères', async () => {
    const dto = plainToInstance(
      CreateIngredientDto,
      body(text(MAX_INGREDIENT_NAME_LENGTH)),
    );
    expect(await messagesOf(dto)).toEqual([]);
  });

  it('CreateIngredientDto : refuse 121 caractères en français', async () => {
    const dto = plainToInstance(
      CreateIngredientDto,
      body(text(MAX_INGREDIENT_NAME_LENGTH + 1)),
    );
    expect(await messagesOf(dto)).toEqual([MESSAGES.name]);
  });

  it('contrôle la longueur de la valeur nettoyée', async () => {
    const dto = plainToInstance(
      CreateIngredientDto,
      body(`  <b>${text(MAX_INGREDIENT_NAME_LENGTH)}</b> `),
    );
    expect(await messagesOf(dto)).toEqual([]);
  });
});

describe('Import : mêmes bornes que la saisie manuelle', () => {
  const draft = (overrides: Record<string, unknown>) =>
    plainToInstance(ConfirmImportDto, {
      title: 'Tarte',
      ingredients: [{ name: 'Farine', quantity: 1, unit: 'G' }],
      ...overrides,
    });

  it('accepte les valeurs exactement à la borne', async () => {
    const dto = draft({
      title: text(MAX_TITLE_LENGTH),
      description: text(MAX_DESCRIPTION_LENGTH),
      ingredients: [
        { name: text(MAX_INGREDIENT_NAME_LENGTH), quantity: 1, unit: 'G' },
      ],
      steps: [{ stepOrder: 1, instruction: text(MAX_STEP_LENGTH) }],
    });
    expect(await messagesOf(dto)).toEqual([]);
  });

  it('refuse borne + 1 avec les mêmes messages que la saisie manuelle', async () => {
    const dto = draft({
      title: text(MAX_TITLE_LENGTH + 1),
      description: text(MAX_DESCRIPTION_LENGTH + 1),
      ingredients: [
        { name: text(MAX_INGREDIENT_NAME_LENGTH + 1), quantity: 1, unit: 'G' },
      ],
      steps: [{ stepOrder: 1, instruction: text(MAX_STEP_LENGTH + 1) }],
    });
    expect((await messagesOf(dto)).sort()).toEqual(
      [
        MESSAGES.title,
        MESSAGES.description,
        MESSAGES.name,
        MESSAGES.instruction,
      ].sort(),
    );
  });
});
