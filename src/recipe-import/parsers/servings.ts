const MAX_SERVINGS = 500;

function fromNumber(value: number): number | undefined {
  const rounded = Math.round(value);
  return Number.isFinite(value) && rounded >= 1 && rounded <= MAX_SERVINGS
    ? rounded
    : undefined;
}

function fromString(value: string): number | undefined {
  // Premier nombre entier du texte : « 4 personnes », « 6 parts », « 4-6 parts » donnent 4, 6, 4.
  const match = /\d{1,6}/.exec(value.slice(0, 200));
  return match ? fromNumber(Number(match[0])) : undefined;
}

/** `recipeYield` : nombre, chaîne ou tableau des deux ; tout autre type est ignoré. */
export function parseServings(value: unknown): number | undefined {
  if (typeof value === 'number') return fromNumber(value);
  if (typeof value === 'string') return fromString(value);
  if (Array.isArray(value)) {
    for (const item of value.slice(0, 10)) {
      if (typeof item !== 'number' && typeof item !== 'string') continue;
      const parsed = parseServings(item);
      if (parsed !== undefined) return parsed;
    }
  }
  return undefined;
}
