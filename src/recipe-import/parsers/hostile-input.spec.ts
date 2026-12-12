import { findJsonLdRecipe } from './json-ld';
import { buildRecipeDraft } from './recipe-draft';
import { extractSteps } from './steps';
import { cleanText } from './text';

// Entrées hostiles : le temps de calcul ne doit pas dépendre de la taille de la
// page (2 Mo au plus). Sur une machine de développement, chaque cas dure moins de
// 150 ms ; avant le plafonnement des entrées, ils duraient de 1,5 s à plus de 80 s.
// Le seuil est large pour ne pas être fragile sur une CI chargée.
const MAX_MS = 500;

function elapsed(fn: () => void): number {
  const start = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - start) / 1e6;
}

function expectFast(fn: () => void, maxMs = MAX_MS): void {
  expect(elapsed(fn)).toBeLessThan(maxMs);
}

const MAX_PAGE = 2 * 1024 * 1024;

function page(recipe: Record<string, unknown>): string {
  const html = `<html><head><script type="application/ld+json">${JSON.stringify({ '@type': 'Recipe', name: 'Tarte', ...recipe })}</script></head></html>`;
  // Une page de plus de 2 Mo est refusée par le récupérateur avant l'analyse.
  expect(html.length).toBeLessThanOrEqual(MAX_PAGE);
  return html;
}

// Le chemin complet de l'analyse (recherche JSON-LD puis brouillon), sans réseau.
function analyse(html: string) {
  const recipe = findJsonLdRecipe(html);
  if (!recipe) throw new Error('recette attendue');
  return buildRecipeDraft(recipe, 'https://exemple.fr/r', []);
}

// Construit la page hors de la mesure, puis chronomètre l'analyse seule.
function expectAnalysisFast(
  fields: Record<string, unknown>,
  maxMs = MAX_MS,
): void {
  const html = page(fields);
  expectFast(() => analyse(html), maxMs);
}

describe('entrées hostiles : durée bornée', () => {
  describe('recipeInstructions en chaîne unique (C1, C2)', () => {
    it.each([
      ['800 Ko de <b>', '<b>'.repeat(266000)],
      ['1 Mo de <i>', '<i>'.repeat(333000)],
      ['800 Ko de <div>', '<div>'.repeat(133000)],
      ['800 Ko de « <br » jamais fermé', '<br '.repeat(200000)],
      ['800 Ko de « </p » jamais fermé', '</p '.repeat(200000)],
      ['500 000 lignes « - »', '-\n'.repeat(500000)],
      ['1 Mo de lignes vides', '\n'.repeat(1000000)],
      ['800 Ko de « <b>x</b> » par ligne', '<b>x</b>\n'.repeat(100000)],
      ['1 Mo de « &amp; »', '&amp;'.repeat(200000)],
    ])('extractSteps : %s', (_label, text) => {
      expectFast(() => extractSteps(text));
    });

    it.each([
      ['<br ', 202000],
      ['</p ', 202000],
      ['<b>', 202000],
      ['<', 202000],
    ])('cleanText avec une grande borne : %j répété', (unit, maxLength) => {
      expectFast(() =>
        cleanText(
          unit.repeat(Math.ceil((maxLength * 4) / unit.length)),
          maxLength,
        ),
      );
    });

    it('renvoie des étapes bornées et assainies, sans « < » ni « > »', () => {
      const { steps } = extractSteps('<b>étape</b>\n'.repeat(500));
      expect(steps).toHaveLength(100);
      expect(steps.every((step) => step === 'étape')).toBe(true);
    });
  });

  it('avertit quand une chaîne d’instructions a été coupée, sans parler de 100 étapes', () => {
    const built = buildRecipeDraft(
      {
        '@type': 'Recipe',
        name: 'x',
        recipeInstructions: `Première${'\n'.repeat(500)}`,
      },
      'https://exemple.fr/',
      [],
    );
    expect(built?.warnings).toContain(
      'Les instructions de la page sont très longues : la fin a pu être ignorée.',
    );
    expect(built?.warnings.some((w) => w.includes('plus de 100 étapes'))).toBe(
      false,
    );
  });

  describe('recipeInstructions en tableau', () => {
    it('254 étapes de « <br » jamais fermé', () => {
      expectAnalysisFast({
        recipeInstructions: Array.from({ length: 254 }, () =>
          '<br '.repeat(2050),
        ),
      });
    });

    it('250 étapes de 8 Ko avec 33 balises et des entités (coût linéaire de sanitize-html)', () => {
      const step = '<b>'.repeat(33) + 'a&amp;'.repeat(1300);
      // Pire cas réel : tout passe par sanitize-html (environ 2,5 Mo/s), au plus
      // 300 nœuds de 4 Ko. Seuil plus large : c'est le cas le plus lourd.
      expectAnalysisFast(
        { recipeInstructions: Array.from({ length: 250 }, () => step) },
        1000,
      );
    });

    it('milliers d’éléments piégés avant les vraies étapes : le nœud examiné est borné', () => {
      expectAnalysisFast({
        recipeInstructions: Array.from({ length: 100000 }, () => '<b>'),
      });
    });
  });

  describe('recipeIngredient (C3)', () => {
    it.each([
      ['349 000 lignes « <b> »', '<b>', 349000],
      ['500 000 lignes « - »', '-', 500000],
      ['524 000 lignes « 1 »', '1', 524000],
      ['699 000 lignes vides', '', 699000],
      ['400 000 lignes « (( »', '((', 400000],
    ])('buildRecipeDraft : %s', (_label, line, count) => {
      const recipe = {
        '@type': 'Recipe',
        name: 'x',
        recipeInstructions: ['Cuire'],
        recipeIngredient: Array.from({ length: count }, () => line),
      };
      // Mesures de 50 à 170 ms : seuil large pour une CI chargée.
      expectFast(
        () => buildRecipeDraft(recipe, 'https://exemple.fr/', []),
        1000,
      );
    });

    it('examine au plus 300 lignes, avertit, et garde les lisibles parmi elles', () => {
      const lines = [
        ...Array.from({ length: 299 }, () => '-'),
        '2 œufs',
        '3 pommes',
      ];
      const built = buildRecipeDraft(
        { '@type': 'Recipe', name: 'x', recipeIngredient: lines },
        'https://exemple.fr/',
        [],
      );
      expect(built?.draft.ingredients.map((l) => l.name)).toEqual(['Œufs']);
      expect(built?.warnings).toContain(
        "La page compte plus de 300 lignes d'ingrédients : seules les 300 premières sont examinées.",
      );
    });

    it('n’avertit pas à exactement 300 lignes', () => {
      const built = buildRecipeDraft(
        {
          '@type': 'Recipe',
          name: 'x',
          recipeIngredient: Array.from(
            { length: 300 },
            (_, i) => `ingrédient ${i}`,
          ),
        },
        'https://exemple.fr/',
        [],
      );
      expect(built?.warnings.some((w) => w.includes('300 lignes'))).toBe(false);
    });

    it('borne la longueur d’une ligne avant analyse', () => {
      expectFast(() =>
        buildRecipeDraft(
          {
            '@type': 'Recipe',
            name: 'x',
            recipeIngredient: ['1 '.repeat(500000) + 'g', '<b>'.repeat(300000)],
          },
          'https://exemple.fr/',
          [],
        ),
      );
    });
  });

  describe('la route entière sur une page de 2 Mo (sans réseau)', () => {
    it.each([
      [
        'instructions : 1 Mo de <i>',
        { recipeInstructions: '<i>'.repeat(666000) },
      ],
      [
        'ingrédients : 349 000 lignes « <b> »',
        { recipeIngredient: Array.from({ length: 349000 }, () => '<b>') },
      ],
      ['description : 2 Mo de <b>', { description: '<b>'.repeat(600000) }],
    ])('%s', (_label, fields) => {
      // Mesures de 40 à 120 ms : seuil large pour une CI chargée.
      expectAnalysisFast({ recipeIngredient: ['2 œufs'], ...fields }, 1000);
    });

    it('rend un brouillon exploitable malgré le bruit', () => {
      const built = analyse(
        page({
          recipeInstructions: '<i>'.repeat(666000),
          recipeIngredient: ['2 œufs'],
        }),
      );
      expect(built?.draft.ingredients).toHaveLength(1);
      expect(JSON.stringify(built)).not.toMatch(/[<>]/);
    });
  });
});
