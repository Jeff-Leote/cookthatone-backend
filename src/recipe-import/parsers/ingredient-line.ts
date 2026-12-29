import { Unit } from '@prisma/client';
import { capitalizeFirst } from '../../common/capitalize';
import { roundQuantity } from '../../common/units';
import {
  MAX_INGREDIENT_NAME_LENGTH,
  MAX_INGREDIENT_RAW_LENGTH,
} from '../recipe-import.constants';
import { cleanText } from './text';

export interface ParsedIngredientLine {
  rawText: string;
  name: string;
  quantity: number | null;
  unit: Unit;
  /** La ligne donnait un intervalle (« 2-3 ») : la borne basse est retenue. */
  rangeLowerBound: boolean;
}

const UNICODE_FRACTIONS: Record<string, number> = {
  '½': 1 / 2,
  '⅓': 1 / 3,
  '⅔': 2 / 3,
  '¼': 1 / 4,
  '¾': 3 / 4,
  '⅕': 1 / 5,
  '⅖': 2 / 5,
  '⅗': 3 / 5,
  '⅘': 4 / 5,
  '⅙': 1 / 6,
  '⅚': 5 / 6,
  '⅛': 1 / 8,
  '⅜': 3 / 8,
  '⅝': 5 / 8,
  '⅞': 7 / 8,
};
const FRACTION_CHARS = Object.keys(UNICODE_FRACTIONS).join('');
const MAX_QUANTITY = 1_000_000;

// Ordre : nombre mixte (« 1 1/2 »), entier et fraction Unicode (« 1½ »), fraction
// Unicode seule, fraction (« 1/2 »), décimal (virgule ou point), entier.
const NUMBER = String.raw`(?:\d+\s+\d+/\d+|\d+\s*[${FRACTION_CHARS}]|[${FRACTION_CHARS}]|\d+/\d+|\d+[.,]\d+|\d+)`;
const RANGE_SEPARATOR = String.raw`(?:\s*[-–—]\s*|\s+(?:à|to|ou|or)\s+)`;
const QUANTITY = new RegExp(
  String.raw`^\s*(?:(?:environ|env\.?|about|approx\.?|~)\s*)?(${NUMBER})(?:${RANGE_SEPARATOR}(${NUMBER})(?![\d/]))?`,
  'i',
);
// « un » et « une » valent 1, sauf dans « un peu de ».
const ARTICLE_QUANTITY = /^\s*(?:une|un)(?=\s)(?!\s+peu\b)/i;

const SPOON = String.raw`cuill?(?:[èée]re?s?|[èée]es?|\.)?`;
const UNIT_PATTERNS: ReadonlyArray<readonly [Unit, string]> = [
  [Unit.KG, 'kgs?|kilos?|kilogrammes?|kilograms?'],
  [Unit.G, 'gr?s?|grammes?|grams?'],
  [Unit.ML, 'mls?|millilitres?|milliliters?'],
  [Unit.CL, 'cls?|centilitres?|centiliters?'],
  [Unit.L, 'l|litres?|liters?'],
  [
    Unit.CUILLERE_A_SOUPE,
    String.raw`c\.?\s*[àa]\.?\s*s(?:oupe)?\.?|c\.\s*s\.?|c[àa]s|${SPOON}\s*[àa]\s*soupe|tbsp|tbs|tablespoons?`,
  ],
  [
    Unit.CUILLERE_A_CAFE,
    String.raw`c\.?\s*[àa]\.?\s*c(?:af[ée])?\.?|c\.\s*c\.?|c[àa]c|${SPOON}\s*[àa]\s*(?:caf[ée]|th[ée])|tsp|teaspoons?`,
  ],
  [Unit.TASSE, 'tasses?|cups?'],
  [Unit.PINCEE, 'pinc[ée]es?|pinch(?:es)?'],
  [Unit.PIECE, 'pi[èe]ces?|pcs?'],
];
// Une unité n'en est une que si aucune lettre ou chiffre ne la prolonge
// (« gousse » ne commence pas par l'unité « g »).
const UNIT_MATCHERS = UNIT_PATTERNS.map(
  ([unit, pattern]) =>
    [
      unit,
      new RegExp(String.raw`^\s*(?:${pattern})\.?(?![\p{L}\d])`, 'iu'),
    ] as const,
);

const LEADING_PARTICLE =
  /^(?:de\s+la\s+|de\s+l['’]|de\s+|du\s+|des\s+|d['’]|of\s+)/i;
const PARTICLE_BEFORE_UNIT = /^\s*(?:de|d['’]|of)\s*/i;
// « un peu de sel », « quelques feuilles de menthe » : mot de quantité vague, sans valeur.
const LEADING_VAGUE = /^(?:un\s+peu\s+|quelques\s+)/i;
const TRAILING_COMMENT =
  /\s*(?:,\s*)?(?:au\s+go[ûu]t|[àa]\s+volont[ée]|selon\s+le\s+go[ûu]t|to\s+taste)\s*$/i;

function parseNumber(token: string): number {
  const text = token.trim();
  const mixed = /^(\d+)\s+(\d+)\/(\d+)$/.exec(text);
  if (mixed) return Number(mixed[1]) + Number(mixed[2]) / Number(mixed[3]);
  const withFraction = new RegExp(
    String.raw`^(\d+)?\s*([${FRACTION_CHARS}])$`,
  ).exec(text);
  if (withFraction) {
    return Number(withFraction[1] ?? 0) + UNICODE_FRACTIONS[withFraction[2]];
  }
  const fraction = /^(\d+)\/(\d+)$/.exec(text);
  if (fraction) return Number(fraction[1]) / Number(fraction[2]);
  return Number(text.replace(',', '.'));
}

function cleanName(value: string): string {
  // Tout ce qui suit une virgule ou un point-virgule est un commentaire.
  const name = value.split(/[,;]/)[0].replace(TRAILING_COMMENT, '');
  return name
    .replace(/^[\s\-–•*.:)]+/, '')
    .replace(/[\s.:;,\-–]+$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Découpe une ligne de `recipeIngredient` en quantité, unité et nom.
 * Quantité absente : `null`, sans valeur inventée. Unité absente ou inconnue
 * (« gousse », « botte ») : `PIECE`, et le mot reste dans le nom.
 * Renvoie `null` quand il ne reste aucun nom.
 */
export function parseIngredientLine(raw: string): ParsedIngredientLine | null {
  const rawText = cleanText(raw, MAX_INGREDIENT_RAW_LENGTH);
  if (rawText === '') return null;

  // Les parenthèses sont retirées d'abord : « 1 boîte (400 g) de maïs ».
  let rest = rawText.replace(/\([^)]*\)?/g, ' ').replace(/^[\s•*\-–]+/, '');
  let quantity: number | null = null;
  let rangeLowerBound = false;
  let unit: Unit = Unit.PIECE;
  let unitFound = false;
  let hasQuantityToken = false;

  const quantityMatch = QUANTITY.exec(rest);
  if (quantityMatch) {
    hasQuantityToken = true;
    const value = roundQuantity(parseNumber(quantityMatch[1]));
    if (Number.isFinite(value) && value > 0 && value <= MAX_QUANTITY) {
      quantity = value;
      rangeLowerBound = quantityMatch[2] !== undefined;
    }
    rest = rest.slice(quantityMatch[0].length);
  } else {
    const article = ARTICLE_QUANTITY.exec(rest);
    if (article) {
      hasQuantityToken = true;
      quantity = 1;
      rest = rest.slice(article[0].length);
    }
  }

  // Une unité n'est cherchée qu'après une quantité : « pincée de sel » seul reste un nom.
  if (hasQuantityToken) {
    // « 1/3 de tasse » : le « de » entre la quantité et l'unité est ignoré.
    const withoutParticle = rest.replace(PARTICLE_BEFORE_UNIT, '');
    for (const candidate of [rest, withoutParticle]) {
      for (const [candidateUnit, matcher] of UNIT_MATCHERS) {
        const unitMatch = matcher.exec(candidate);
        if (unitMatch) {
          unit = candidateUnit;
          unitFound = true;
          rest = candidate.slice(unitMatch[0].length);
          break;
        }
      }
      if (unitFound) break;
    }
  }

  let name = cleanName(rest);
  if (LEADING_VAGUE.test(name)) {
    name = name.replace(LEADING_VAGUE, '').replace(LEADING_PARTICLE, '');
  } else if (unitFound) {
    name = name.replace(LEADING_PARTICLE, '');
  }
  name = capitalizeFirst(name.slice(0, MAX_INGREDIENT_NAME_LENGTH));
  if (name === '') return null;

  return { rawText, name, quantity, unit, rangeLowerBound };
}
