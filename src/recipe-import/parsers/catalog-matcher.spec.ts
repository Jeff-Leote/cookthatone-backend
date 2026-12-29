import { Unit } from '@prisma/client';
import {
  buildCatalogIndex,
  findInCatalog,
  normalizeIngredientName,
  type CatalogIngredient,
} from './catalog-matcher';

function ingredient(
  id: string,
  name: string,
  defaultUnit: Unit = Unit.G,
): CatalogIngredient {
  return { id, name, defaultUnit, gramsPerTablespoon: null };
}

describe('normalizeIngredientName', () => {
  it.each([
    ['Œufs', 'oeuf'],
    ['œuf', 'oeuf'],
    ['OEUFS', 'oeuf'],
    ['Crème fraîche', 'creme fraiche'],
    ['creme fraiche', 'creme fraiche'],
    ['Pommes de terre', 'pomme de terre'],
    ['pomme de terre', 'pomme de terre'],
    ['Choux', 'chou'],
    ['Huile d’olive', "huile d'olive"],
    ["huile d'olive", "huile d'olive"],
    ['  Riz   ', 'riz'],
  ])('%j donne la clé %j', (name, key) => {
    expect(normalizeIngredientName(name)).toBe(key);
  });
});

describe('findInCatalog', () => {
  const index = buildCatalogIndex([
    ingredient('1', 'Farine'),
    ingredient('2', 'Œufs', Unit.PIECE),
    ingredient('3', 'Crème fraîche', Unit.ML),
    ingredient('4', 'Pomme de terre', Unit.KG),
  ]);

  it.each([
    ['farine', '1'],
    ['FARINE', '1'],
    ['Œuf', '2'],
    ['oeufs', '2'],
    ['creme fraiche', '3'],
    ['Crèmes fraîches', '3'],
    ['pommes de terre', '4'],
  ])('rapproche %j de l’ingrédient %s', (name, id) => {
    expect(findInCatalog(index, name)?.id).toBe(id);
  });

  it.each([['Beurre'], ['Farine de blé'], ['Œufs durs'], ['']])(
    'ne rapproche pas %j',
    (name) => {
      expect(findInCatalog(index, name)).toBeUndefined();
    },
  );

  it('garde le premier ingrédient quand deux noms ont la même clé', () => {
    const duplicated = buildCatalogIndex([
      ingredient('a', 'Œuf'),
      ingredient('b', 'Oeufs'),
    ]);
    expect(findInCatalog(duplicated, 'oeuf')?.id).toBe('a');
  });

  it('ne trouve rien dans un catalogue vide', () => {
    expect(findInCatalog(buildCatalogIndex([]), 'farine')).toBeUndefined();
  });
});
