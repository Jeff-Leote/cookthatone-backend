import { isHttpUrl } from '../../common/decorators/is-http-url.decorator';
import { areUnitsCompatible, unitLabel } from '../../common/units';
import type {
  ImportDraftDto,
  ImportIngredientLineDto,
} from '../dtos/import-preview-response.dto';
import {
  MAX_DESCRIPTION_LENGTH,
  MAX_INGREDIENT_LINES,
  MAX_INGREDIENTS,
  MAX_STEPS,
  MAX_TITLE_LENGTH,
} from '../recipe-import.constants';
import { capitalizeFirst } from '../../common/capitalize';
import {
  buildCatalogIndex,
  findInCatalog,
  type CatalogIngredient,
} from './catalog-matcher';
import { parseIsoDurationMinutes } from './duration';
import { parseIngredientLine } from './ingredient-line';
import type { JsonObject } from './json-ld';
import { parseServings } from './servings';
import { extractSteps } from './steps';
import { cleanText } from './text';

export interface BuiltDraft {
  draft: ImportDraftDto;
  warnings: string[];
}

const WARNING_QUOTE_LENGTH = 80;

function quote(text: string): string {
  const short =
    text.length > WARNING_QUOTE_LENGTH
      ? `${text.slice(0, WARNING_QUOTE_LENGTH)}…`
      : text;
  return `« ${short} »`;
}

interface IngredientTexts {
  texts: string[];
  /** Vrai quand la page compte plus de lignes que la limite d'examen. */
  capped: boolean;
}

// Le nombre de lignes examinées est borné avant toute analyse : les lignes
// illisibles ne comptent pas parmi les 100 conservées, sans cette borne elles
// seraient illimitées.
function ingredientTexts(value: unknown): IngredientTexts {
  const list: unknown[] = Array.isArray(value) ? value : [value];
  const examined = list.slice(0, MAX_INGREDIENT_LINES);
  return {
    // Une valeur d'un autre type qu'une chaîne est ignorée.
    texts: examined.filter((item): item is string => typeof item === 'string'),
    capped: list.length > MAX_INGREDIENT_LINES,
  };
}

/**
 * Transforme une recette JSON-LD en brouillon au format de `CreateRecipeDto`
 * (`stepOrder`/`instruction`, `ingredientId`/`quantity`/`unit`), complété des
 * champs propres à l'import (`name`, `rawText`, `toCreate`, `unitMismatch`).
 * Renvoie `null` quand la recette n'a ni ingrédient ni étape exploitable.
 * Aucune écriture : le catalogue reçu est en lecture seule.
 */
export function buildRecipeDraft(
  recipe: JsonObject,
  finalUrl: string,
  catalog: readonly CatalogIngredient[],
): BuiltDraft | null {
  const warnings: string[] = [];

  const {
    steps,
    truncated: stepsTruncated,
    incomplete: stepsIncomplete,
  } = extractSteps(recipe.recipeInstructions);

  const index = buildCatalogIndex(catalog);
  const ingredients: ImportIngredientLineDto[] = [];
  const { texts, capped: linesCapped } = ingredientTexts(
    recipe.recipeIngredient,
  );
  let ignoredLines = 0;
  let ingredientsTruncated = false;
  for (const text of texts) {
    const parsed = parseIngredientLine(text);
    if (!parsed) {
      if (text.trim() !== '') ignoredLines++;
      continue;
    }
    if (ingredients.length >= MAX_INGREDIENTS) {
      ingredientsTruncated = true;
      break;
    }
    const known = findInCatalog(index, parsed.name);
    if (parsed.quantity === null) {
      warnings.push(
        `Quantité absente ou illisible pour ${quote(parsed.name)} : à renseigner.`,
      );
    } else if (parsed.rangeLowerBound) {
      warnings.push(
        `Intervalle de quantité dans ${quote(parsed.rawText)} : la borne basse (${parsed.quantity}) est retenue.`,
      );
    }
    const unitMismatch =
      known !== undefined &&
      parsed.quantity !== null &&
      !areUnitsCompatible(
        parsed.unit,
        known.defaultUnit,
        known.gramsPerTablespoon,
      );
    if (known && unitMismatch) {
      warnings.push(
        `Unité à vérifier pour ${quote(known.name)} : « ${unitLabel(parsed.unit)} » n'est pas convertible vers l'unité de l'ingrédient (${unitLabel(known.defaultUnit)}).`,
      );
    }
    ingredients.push({
      ingredientId: known?.id ?? null,
      quantity: parsed.quantity,
      unit: parsed.unit,
      name: parsed.name,
      rawText: parsed.rawText,
      toCreate: known === undefined,
      unitMismatch,
    });
  }

  if (ingredients.length === 0 && steps.length === 0) return null;

  if (linesCapped) {
    warnings.push(
      `La page compte plus de ${MAX_INGREDIENT_LINES} lignes d'ingrédients : seules les ${MAX_INGREDIENT_LINES} premières sont examinées.`,
    );
  }
  if (ingredientsTruncated) {
    warnings.push(
      `La page compte plus de ${MAX_INGREDIENTS} ingrédients : seuls les ${MAX_INGREDIENTS} premiers sont conservés.`,
    );
  }
  if (stepsIncomplete) {
    warnings.push(
      'Les instructions de la page sont très longues : la fin a pu être ignorée.',
    );
  }
  if (stepsTruncated) {
    warnings.push(
      `La page compte plus de ${MAX_STEPS} étapes : seules les ${MAX_STEPS} premières sont conservées.`,
    );
  }
  if (ignoredLines > 0) {
    warnings.push(
      ignoredLines === 1
        ? "Une ligne d'ingrédient illisible a été ignorée."
        : `${ignoredLines} lignes d'ingrédients illisibles ont été ignorées.`,
    );
  }
  if (ingredients.length === 0) {
    warnings.push("Aucun ingrédient n'a été trouvé dans la page.");
  }
  if (steps.length === 0) {
    warnings.push("Aucune étape n'a été trouvée dans la page.");
  }

  const title = capitalizeFirst(cleanText(recipe.name, MAX_TITLE_LENGTH));
  if (title === '') {
    warnings.unshift(
      "Le titre de la recette est absent : saisis-le avant d'enregistrer.",
    );
  }

  const draft: ImportDraftDto = { title, ingredients, steps: [] };
  const description = cleanText(recipe.description, MAX_DESCRIPTION_LENGTH, {
    multiline: true,
  });
  if (description !== '') draft.description = description;
  const servings = parseServings(recipe.recipeYield);
  if (servings !== undefined) draft.servings = servings;
  const prepTimeMin = parseIsoDurationMinutes(recipe.prepTime);
  if (prepTimeMin !== undefined) draft.prepTimeMin = prepTimeMin;
  const cookTimeMin = parseIsoDurationMinutes(recipe.cookTime);
  if (cookTimeMin !== undefined) draft.cookTimeMin = cookTimeMin;
  // Même validation que `@IsHttpUrl()` : une adresse refusée à l'enregistrement
  // ne doit pas être proposée dans le brouillon.
  if (isHttpUrl(finalUrl)) draft.sourceUrl = finalUrl;
  draft.steps = steps.map((instruction, position) => ({
    stepOrder: position + 1,
    instruction,
  }));

  return { draft, warnings };
}
