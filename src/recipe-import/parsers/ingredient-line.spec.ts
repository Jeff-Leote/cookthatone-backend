import { Unit } from '@prisma/client';
import { parseIngredientLine } from './ingredient-line';

describe('parseIngredientLine', () => {
  // [ligne, quantité, unité, nom, intervalle]
  const cases: Array<[string, number | null, Unit, string, boolean?]> = [
    ['200 g de farine', 200, Unit.G, 'Farine'],
    ['2 œufs', 2, Unit.PIECE, 'Œufs'],
    ['1/2 cuillère à café de sel', 0.5, Unit.CUILLERE_A_CAFE, 'Sel'],
    ['1 1/2 tasse de lait', 1.5, Unit.TASSE, 'Lait'],
    ['2-3 pincées de poivre', 2, Unit.PINCEE, 'Poivre', true],
    ["3 c. à s. d'huile d'olive", 3, Unit.CUILLERE_A_SOUPE, "Huile d'olive"],
    ['½ l de crème', 0.5, Unit.L, 'Crème'],
    ['sel', null, Unit.PIECE, 'Sel'],
    ["1 gousse d'ail", 1, Unit.PIECE, "Gousse d'ail"],
    ['250ml de lait', 250, Unit.ML, 'Lait'],
    ['1,5 kg de pommes de terre', 1.5, Unit.KG, 'Pommes de terre'],
    ['poivre au goût', null, Unit.PIECE, 'Poivre'],
    ['1.5 kg de pommes de terre', 1.5, Unit.KG, 'Pommes de terre'],
    ['1½ tasse de sucre', 1.5, Unit.TASSE, 'Sucre'],
    ['1 ½ tasse de sucre', 1.5, Unit.TASSE, 'Sucre'],
    ['¾ tasse de sucre', 0.75, Unit.TASSE, 'Sucre'],
    ['1/3 de tasse de sucre', 0.333, Unit.TASSE, 'Sucre'],
    ['2 à 3 pommes', 2, Unit.PIECE, 'Pommes', true],
    ['2 – 3 pommes', 2, Unit.PIECE, 'Pommes', true],
    ['1 - 2 c. à soupe de miel', 1, Unit.CUILLERE_A_SOUPE, 'Miel', true],
    ['3 càs de sucre', 3, Unit.CUILLERE_A_SOUPE, 'Sucre'],
    ['2 cuil. à soupe de miel', 2, Unit.CUILLERE_A_SOUPE, 'Miel'],
    ['2 cuillères à soupe de miel', 2, Unit.CUILLERE_A_SOUPE, 'Miel'],
    ['1 cuillère à café de cannelle', 1, Unit.CUILLERE_A_CAFE, 'Cannelle'],
    ['2 c.c. de thym', 2, Unit.CUILLERE_A_CAFE, 'Thym'],
    ['1 c. à c. de sel', 1, Unit.CUILLERE_A_CAFE, 'Sel'],
    ['1 càc de sel', 1, Unit.CUILLERE_A_CAFE, 'Sel'],
    ['2 tbsp olive oil', 2, Unit.CUILLERE_A_SOUPE, 'Olive oil'],
    ['1 tsp salt', 1, Unit.CUILLERE_A_CAFE, 'Salt'],
    ['2 cups flour', 2, Unit.TASSE, 'Flour'],
    ['1 pinch of salt', 1, Unit.PINCEE, 'Salt'],
    ['200 gr de beurre', 200, Unit.G, 'Beurre'],
    ['200 grammes de beurre', 200, Unit.G, 'Beurre'],
    ['2 litres de lait', 2, Unit.L, 'Lait'],
    ['1 litre de lait', 1, Unit.L, 'Lait'],
    ['20 cl de crème', 20, Unit.CL, 'Crème'],
    ['500 ml de bouillon', 500, Unit.ML, 'Bouillon'],
    ['2 kg de farine', 2, Unit.KG, 'Farine'],
    ['3 pièces de poulet', 3, Unit.PIECE, 'Poulet'],
    ['une pincée de sel', 1, Unit.PINCEE, 'Sel'],
    ['un oignon', 1, Unit.PIECE, 'Oignon'],
    ['un peu de muscade', null, Unit.PIECE, 'Muscade'],
    ['quelques feuilles de menthe', null, Unit.PIECE, 'Feuilles de menthe'],
    ["200 g d'amandes", 200, Unit.G, 'Amandes'],
    ["1 l d'eau", 1, Unit.L, 'Eau'],
    ["100 ml de l'huile", 100, Unit.ML, 'Huile'],
    ['100 g de la farine', 100, Unit.G, 'Farine'],
    ['200 g. de farine', 200, Unit.G, 'Farine'],
    ['3 grosses tomates', 3, Unit.PIECE, 'Grosses tomates'],
    ['1 botte de persil', 1, Unit.PIECE, 'Botte de persil'],
    ['2 oignons, émincés', 2, Unit.PIECE, 'Oignons'],
    ['1 boîte (400 g) de maïs', 1, Unit.PIECE, 'Boîte de maïs'],
    ['100 g de beurre fondu (doux)', 100, Unit.G, 'Beurre fondu'],
    ['environ 200 g de sucre', 200, Unit.G, 'Sucre'],
    ['- 200 g de sucre', 200, Unit.G, 'Sucre'],
    ['• 2 œufs', 2, Unit.PIECE, 'Œufs'],
    ['3 oeufs', 3, Unit.PIECE, 'Oeufs'],
    ['1 g de safran', 1, Unit.G, 'Safran'],
    ['0 g de sel', null, Unit.G, 'Sel'],
    ['1/0 tasse de sel', null, Unit.TASSE, 'Sel'],
    ['sel, poivre', null, Unit.PIECE, 'Sel'],
  ];

  it.each(cases)(
    '« %s » donne %p %s « %s »',
    (line, quantity, unit, name, range = false) => {
      expect(parseIngredientLine(line)).toEqual({
        rawText: expect.any(String) as string,
        name,
        quantity,
        unit,
        rangeLowerBound: range,
      });
    },
  );

  it('conserve la ligne assainie dans rawText', () => {
    expect(parseIngredientLine('  200   g de <b>farine</b> ')?.rawText).toBe(
      '200 g de farine',
    );
  });

  it('retire un script de la ligne', () => {
    const parsed = parseIngredientLine('2 œufs<script>alert(1)</script>');
    expect(parsed?.name).toBe('Œufs');
    expect(parsed?.rawText).not.toContain('script');
  });

  it.each([
    [''],
    ['   '],
    ['200 g'],
    ['(facultatif)'],
    ['<br>'],
    ['2 c. à s.'],
  ])('renvoie null pour %j (aucun nom)', (line) => {
    expect(parseIngredientLine(line)).toBeNull();
  });

  it('borne le nom à 120 caractères', () => {
    const parsed = parseIngredientLine(`1 ${'a'.repeat(500)}`);
    expect(parsed?.name.length).toBeLessThanOrEqual(120);
  });

  it('ne plante pas sur une ligne pathologique', () => {
    const start = Date.now();
    parseIngredientLine(`${'1 '.repeat(5000)}g`);
    parseIngredientLine(`${'('.repeat(5000)}`);
    expect(Date.now() - start).toBeLessThan(1000);
  });
});
