import { findJsonLdRecipe } from './json-ld';
import { buildRecipeDraft } from './recipe-draft';
import { extractSteps } from './steps';
import { cleanText } from './text';

// Entrées hostiles : le temps de calcul ne doit pas dépendre de la taille de la
// page (2 Mo au plus). Avant le plafonnement des entrées, les cas ci-dessous
// duraient de 1,5 s à plus de 80 s ; une fois chauffés, ils durent de 0,05 à
// 115 ms sur une machine de développement.
//
// Un seuil en millisecondes n'est pas fiable : sous charge (suite complète, CI
// partagée), la même exécution est de 3 à 10 fois plus lente. La mesure est donc
// relative : chaque entrée hostile est chronométrée avec une entrée normale de
// même taille, dans le même test, en alternance (la charge touche les deux de la
// même façon), après un échauffement, et on compare les médianes de plusieurs
// exécutions (un pic isolé ne compte pas).
//   - RATIO : l'entrée hostile peut coûter plus cher qu'une entrée normale (le
//     retrait de balises « <br » jamais fermées lit environ 100 caractères par
//     « < », soit 30 fois le coût d'un texte sans balise ; 6 fois pour les 250
//     étapes de 8 Ko, qui passent toutes par sanitize-html). 150 laisse une marge
//     de 5 sur le pire rapport mesuré, alors qu'un temps quadratique fait un
//     rapport de plusieurs milliers.
//   - REF_FLOOR_MS : évite qu'une référence de quelques microsecondes, plus
//     sensible au bruit du minuteur, ne rende le budget dérisoire.
//   - GUARD_MS : garde-fou absolu, volontairement large. Il attrape ce que le
//     rapport ne voit pas : un défaut commun à l'entrée hostile et à l'entrée
//     normale (par exemple un plafond retiré dans une fonction partagée).
const RATIO = 150;
const REF_FLOOR_MS = 1;
const GUARD_MS = 5000;
const RUNS = 5;

// Les mesures répétées sous charge peuvent dépasser les 5 s par défaut de Jest ;
// un code synchrone ne peut de toute façon pas être interrompu par ce délai.
jest.setTimeout(60_000);

function elapsed(fn: () => void): number {
  const start = process.hrtime.bigint();
  fn();
  return Number(process.hrtime.bigint() - start) / 1e6;
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

// Texte normal (lignes de recette) de la longueur demandée : la référence d'une
// entrée hostile de même taille. Les entrées sont construites hors de la mesure.
// Dans une page, on sépare par des espaces : un saut de ligne s'y écrit « \n »
// et la page de référence dépasserait les 2 Mo.
function normalText(length: number, separator = '\n'): string {
  const line = `Mélanger la pâte avec les œufs.${separator}`;
  return line.repeat(Math.ceil(length / line.length)).slice(0, length);
}

function expectBounded<T>(
  analyse: (input: T) => unknown,
  hostile: T,
  reference: T,
): void {
  // Échauffement (JIT), écarté de la médiane. S'il dépasse déjà le garde-fou, on
  // s'arrête là : répéter une analyse de plusieurs secondes serait sans objet.
  expect(elapsed(() => analyse(hostile))).toBeLessThan(GUARD_MS);
  elapsed(() => analyse(reference));

  const hostileRuns: number[] = [];
  const referenceRuns: number[] = [];
  for (let run = 0; run < RUNS; run++) {
    hostileRuns.push(elapsed(() => analyse(hostile)));
    referenceRuns.push(elapsed(() => analyse(reference)));
  }
  const hostileMs = median(hostileRuns);
  const referenceMs = median(referenceRuns);

  expect(hostileMs).toBeLessThan(GUARD_MS);
  expect(hostileMs).toBeLessThan(RATIO * Math.max(referenceMs, REF_FLOOR_MS));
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

// Construit les pages hors de la mesure, puis chronomètre l'analyse seule.
function expectAnalysisBounded(
  fields: Record<string, unknown>,
  referenceFields: Record<string, unknown>,
): void {
  expectBounded(analyse, page(fields), page(referenceFields));
}

function draftOf(recipe: Record<string, unknown>) {
  return buildRecipeDraft(recipe, 'https://exemple.fr/', []);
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
      expectBounded(extractSteps, text, normalText(text.length));
    });

    it.each([
      ['<br ', 202000],
      ['</p ', 202000],
      ['<b>', 202000],
      ['<', 202000],
    ])('cleanText avec une grande borne : %j répété', (unit, maxLength) => {
      const hostile = unit.repeat(Math.ceil((maxLength * 4) / unit.length));
      expectBounded(
        (text) => cleanText(text, maxLength),
        hostile,
        normalText(hostile.length),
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
      expectAnalysisBounded(
        {
          recipeInstructions: Array.from({ length: 254 }, () =>
            '<br '.repeat(2050),
          ),
        },
        {
          recipeInstructions: Array.from({ length: 254 }, () =>
            normalText(8200, ' '),
          ),
        },
      );
    });

    it('250 étapes de 8 Ko avec 33 balises et des entités (coût linéaire de sanitize-html)', () => {
      const step = '<b>'.repeat(33) + 'a&amp;'.repeat(1300);
      // Pire cas réel : tout passe par sanitize-html (environ 2,5 Mo/s), au plus
      // 300 nœuds de 4 Ko. C'était le test instable sous charge (#156) : un seuil
      // fixe de 1 s échouait avec 1,1 s mesuré, alors que le rapport à une entrée
      // normale reste autour de 2 à 6.
      expectAnalysisBounded(
        { recipeInstructions: Array.from({ length: 250 }, () => step) },
        {
          recipeInstructions: Array.from({ length: 250 }, () =>
            normalText(step.length, ' '),
          ),
        },
      );
    });

    it('milliers d’éléments piégés avant les vraies étapes : le nœud examiné est borné', () => {
      expectAnalysisBounded(
        { recipeInstructions: Array.from({ length: 100000 }, () => '<b>') },
        { recipeInstructions: Array.from({ length: 100000 }, () => 'Cuire') },
      );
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
      const recipeWith = (ingredientLine: string) => ({
        '@type': 'Recipe',
        name: 'x',
        recipeInstructions: ['Cuire'],
        recipeIngredient: Array.from({ length: count }, () => ingredientLine),
      });
      expectBounded(draftOf, recipeWith(line), recipeWith('2 œufs'));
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
      expectBounded(
        draftOf,
        {
          '@type': 'Recipe',
          name: 'x',
          recipeIngredient: ['1 '.repeat(500000) + 'g', '<b>'.repeat(300000)],
        },
        {
          '@type': 'Recipe',
          name: 'x',
          recipeIngredient: [
            '200 g de farine '.repeat(62500),
            'Farine de blé '.repeat(70000),
          ],
        },
      );
    });
  });

  describe('la route entière sur une page de 2 Mo (sans réseau)', () => {
    it.each([
      [
        'instructions : 1 Mo de <i>',
        { recipeInstructions: '<i>'.repeat(666000) },
        { recipeInstructions: normalText(666000 * 3, ' ') },
      ],
      [
        'ingrédients : 349 000 lignes « <b> »',
        { recipeIngredient: Array.from({ length: 349000 }, () => '<b>') },
        { recipeIngredient: Array.from({ length: 349000 }, () => 'sel') },
      ],
      [
        'description : 2 Mo de <b>',
        { description: '<b>'.repeat(600000) },
        { description: normalText(600000 * 3, ' ') },
      ],
    ])('%s', (_label, fields, referenceFields) => {
      expectAnalysisBounded(
        { recipeIngredient: ['2 œufs'], ...fields },
        { recipeIngredient: ['2 œufs'], ...referenceFields },
      );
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
