import type { Unit } from '@prisma/client';

export interface CatalogIngredient {
  id: string;
  name: string;
  defaultUnit: Unit;
  gramsPerTablespoon: number | null;
}

/**
 * Clé de comparaison d'un nom d'ingrédient : insensible à la casse et aux
 * accents, « œ » lu « oe », pluriel simple retiré mot à mot (« œufs » et « œuf »,
 * « pommes de terre » et « pomme de terre »).
 */
export function normalizeIngredientName(name: string): string {
  return name
    .replace(/[œŒ]/g, 'oe')
    .replace(/[æÆ]/g, 'ae')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[’']/g, "'")
    .split(/[\s]+/)
    .map((word) => (word.length > 3 ? word.replace(/[sx]$/, '') : word))
    .join(' ')
    .trim();
}

/** Index des ingrédients d'un seul utilisateur : l'appelant ne lui passe jamais ceux d'un autre. */
export function buildCatalogIndex(
  ingredients: readonly CatalogIngredient[],
): Map<string, CatalogIngredient> {
  const index = new Map<string, CatalogIngredient>();
  for (const ingredient of ingredients) {
    const key = normalizeIngredientName(ingredient.name);
    // Le premier gagne : le catalogue est trié par nom, le résultat est stable.
    if (!index.has(key)) index.set(key, ingredient);
  }
  return index;
}

export function findInCatalog(
  index: ReadonlyMap<string, CatalogIngredient>,
  name: string,
): CatalogIngredient | undefined {
  return index.get(normalizeIngredientName(name));
}
