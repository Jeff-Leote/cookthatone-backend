import { MAX_STEP_LENGTH, MAX_STEPS } from '../recipe-import.constants';
import { isRecord, typesOf } from './json-ld';
import { cleanText, SEGMENT_BREAK } from './text';

const MAX_DEPTH = 6;
// Chaque visite d'un nœud peut appeler cleanText : le total reste borné même si
// la page empile des milliers d'éléments vides ou piégés.
const MAX_NODES = 300;
// Segments examinés dans une chaîne unique (les lignes vides comptent), et
// taille d'entrée correspondante : une page de 2 Mo ne coûte pas plus cher.
const MAX_SEGMENTS = MAX_STEPS * 4;
const SEGMENT_INPUT_LIMIT = (MAX_STEP_LENGTH * 2 + 200) * MAX_STEPS;
// « 1. Mélanger », « 2) Cuire » : la numérotation est refaite par l'import.
const LEADING_NUMBER = /^\d{1,2}\s*[.)]\s+/;

export interface ExtractedSteps {
  steps: string[];
  /** Vrai quand la page compte plus d'étapes que la limite. */
  truncated: boolean;
  /**
   * Vrai quand une chaîne trop longue ou trop découpée a été coupée sans que la
   * limite d'étapes soit dépassée : la fin a pu être ignorée.
   */
  incomplete: boolean;
}

function pushStep(out: string[], text: string): void {
  const instruction = text.replace(LEADING_NUMBER, '').trim();
  if (instruction !== '') out.push(instruction);
}

function collect(
  node: unknown,
  depth: number,
  out: string[],
  budget: { nodes: number },
): void {
  if (out.length > MAX_STEPS || depth > MAX_DEPTH || budget.nodes-- <= 0) {
    return;
  }
  if (typeof node === 'string') {
    pushStep(out, cleanText(node, MAX_STEP_LENGTH, { multiline: true }));
    return;
  }
  if (Array.isArray(node)) {
    for (const item of node) collect(item, depth + 1, out, budget);
    return;
  }
  if (!isRecord(node)) return;

  const types = typesOf(node);
  // Une section n'est qu'un regroupement : seul son contenu compte, jamais son nom.
  if (types.includes('howtosection') || node.itemListElement !== undefined) {
    collect(node.itemListElement, depth + 1, out, budget);
    return;
  }
  if (types.includes('howtotip')) return;
  const text = cleanText(node.text, MAX_STEP_LENGTH, { multiline: true });
  pushStep(
    out,
    text !== ''
      ? text
      : cleanText(node.name, MAX_STEP_LENGTH, { multiline: true }),
  );
}

/**
 * Aplati `recipeInstructions` (chaîne, tableau, `HowToStep`, `HowToSection`
 * imbriquées ou mélange) en une liste d'instructions assainies, dans l'ordre.
 */
export function extractSteps(instructions: unknown): ExtractedSteps {
  const out: string[] = [];
  let incomplete = false;
  if (typeof instructions === 'string') {
    // Une chaîne seule : une étape par ligne ou par fin de bloc. Le découpage
    // précède tout assainissement et s'arrête après un nombre borné de segments
    // (les lignes vides comptent) : le coût ne dépend plus de la taille de la page.
    const raw = instructions.slice(0, SEGMENT_INPUT_LIMIT);
    // Un segment de plus que la borne sert de témoin : exactement MAX_SEGMENTS
    // segments ne signale rien.
    const segments = raw.split(SEGMENT_BREAK, MAX_SEGMENTS + 1);
    incomplete =
      instructions.length > SEGMENT_INPUT_LIMIT ||
      segments.length > MAX_SEGMENTS;
    for (const segment of segments.slice(0, MAX_SEGMENTS)) {
      if (out.length > MAX_STEPS) break;
      pushStep(out, cleanText(segment, MAX_STEP_LENGTH));
    }
  } else {
    collect(instructions, 0, out, { nodes: MAX_NODES });
  }
  return {
    steps: out.slice(0, MAX_STEPS),
    truncated: out.length > MAX_STEPS,
    incomplete: incomplete && out.length <= MAX_STEPS,
  };
}
