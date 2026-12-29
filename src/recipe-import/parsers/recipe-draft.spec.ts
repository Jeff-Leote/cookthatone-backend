import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Unit } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { sanitizeText } from '../../common/decorators/sanitize.decorator';
import { CreateRecipeDto } from '../../recipes/dtos/create-recipe.dto';
import type { CatalogIngredient } from './catalog-matcher';
import { findJsonLdRecipe } from './json-ld';
import { buildRecipeDraft } from './recipe-draft';

const FIXTURES = join(__dirname, '../../../test/fixtures/recettes');

function draftFromFixture(
  file: string,
  catalog: CatalogIngredient[] = [],
  finalUrl = 'https://exemple.fr/recette',
) {
  const recipe = findJsonLdRecipe(readFileSync(join(FIXTURES, file), 'utf8'));
  if (!recipe) throw new Error(`Aucune recette dans ${file}`);
  return buildRecipeDraft(recipe, finalUrl, catalog);
}

function catalogEntry(
  id: string,
  name: string,
  defaultUnit: Unit,
  gramsPerTablespoon: number | null = null,
): CatalogIngredient {
  return { id, name, defaultUnit, gramsPerTablespoon };
}

describe('buildRecipeDraft', () => {
  describe('recette simple (HowToStep, durées ISO)', () => {
    const farineId = '11111111-1111-4111-8111-111111111111';
    const oeufsId = '22222222-2222-4222-8222-222222222222';
    const built = draftFromFixture('recette-simple.html', [
      catalogEntry(farineId, 'Farine', Unit.G),
      catalogEntry(oeufsId, 'Œufs', Unit.PIECE),
    ]);

    it('lit le titre (majuscule), la description assainie, les temps et les parts', () => {
      expect(built?.draft).toMatchObject({
        title: 'Gâteau moelleux au yaourt',
        description: 'Un gâteau très simple qui se prépare en dix minutes.',
        servings: 6,
        prepTimeMin: 15,
        cookTimeMin: 90,
        sourceUrl: 'https://exemple.fr/recette',
      });
    });

    it('numérote les étapes à partir de 1 avec stepOrder et instruction', () => {
      expect(built?.draft.steps).toEqual([
        { stepOrder: 1, instruction: 'Préchauffer le four à 180 °C.' },
        {
          stepOrder: 2,
          instruction:
            'Mélanger la farine, les œufs et le lait dans un saladier.',
        },
        { stepOrder: 3, instruction: 'Enfourner et laisser cuire.' },
      ]);
    });

    it('rapproche les ingrédients connus et signale ceux à créer', () => {
      const lines = built?.draft.ingredients ?? [];
      expect(lines.map((l) => [l.name, l.ingredientId, l.toCreate])).toEqual([
        ['Farine', farineId, false],
        ['Œufs', oeufsId, false],
        ['Sel', null, true],
        ['Lait', null, true],
        ['Beurre fondu', null, true],
        ["Gousse d'ail", null, true],
      ]);
      expect(lines[0]).toMatchObject({
        quantity: 200,
        unit: Unit.G,
        rawText: '200 g de farine',
        unitMismatch: false,
      });
      expect(lines[3]).toMatchObject({ quantity: 1.5, unit: Unit.TASSE });
    });

    it('ne produit aucun avertissement', () => {
      expect(built?.warnings).toEqual([]);
    });
  });

  describe('@graph WordPress (chaîne d’étapes, rendement en tableau)', () => {
    const built = draftFromFixture('recette-wordpress-graph.html');

    it('lit la recette parmi WebSite et Article, avec entités décodées', () => {
      expect(built?.draft).toMatchObject({
        title: 'Soupe de potimarron & châtaignes',
        description: "Une soupe d'automne,\nveloutée et réconfortante.",
        servings: 4,
        prepTimeMin: 20,
        cookTimeMin: 45,
      });
    });

    it('sépare la chaîne d’instructions par lignes et par <br>', () => {
      expect(built?.draft.steps.map((s) => s.instruction)).toEqual([
        'Couper le potimarron en cubes.',
        "Le faire revenir dans l'huile.",
        "Ajouter les châtaignes et couvrir d'eau.",
        'Mixer avec la crème.',
      ]);
    });

    it('signale la quantité absente et l’intervalle', () => {
      expect(built?.warnings).toContain(
        'Intervalle de quantité dans « 2-3 pincées de poivre » : la borne basse (2) est retenue.',
      );
      expect(built?.warnings).toContain(
        'Quantité absente ou illisible pour « Sel » : à renseigner.',
      );
      const salt = built?.draft.ingredients.find((l) => l.name === 'Sel');
      expect(salt).toMatchObject({ quantity: null, unit: Unit.PIECE });
    });
  });

  describe('deux blocs dont un JSON invalide', () => {
    const built = draftFromFixture('deux-blocs-un-invalide.html');

    it('lit le second bloc', () => {
      expect(built?.draft).toMatchObject({
        title: 'Chili végétarien',
        servings: 4,
        prepTimeMin: 10,
        cookTimeMin: 60,
      });
      expect(built?.draft.ingredients.map((l) => l.name)).toEqual([
        'Bouillon',
        'Boîtes de haricots rouges',
        'Tomates',
        'Poivre',
      ]);
      expect(built?.draft.ingredients[0]).toMatchObject({
        quantity: 250,
        unit: Unit.ML,
      });
    });
  });

  describe('@type en tableau et sections imbriquées', () => {
    const built = draftFromFixture('type-tableau-sections.html');

    it('aplatit les sections dans l’ordre', () => {
      expect(built?.draft.steps).toEqual([
        { stepOrder: 1, instruction: 'Faire revenir la viande.' },
        {
          stepOrder: 2,
          instruction: 'Ajouter la sauce tomate et laisser réduire.',
        },
        { stepOrder: 3, instruction: 'Alterner pâtes et sauce dans un plat.' },
        { stepOrder: 4, instruction: 'Enfourner 45 minutes à 180 °C.' },
        { stepOrder: 5, instruction: 'Servir tiède.' },
      ]);
    });

    it('lit les parts, les temps et les unités variées', () => {
      expect(built?.draft).toMatchObject({
        title: 'Lasagnes de la maison',
        servings: 8,
        prepTimeMin: 30,
        cookTimeMin: 75,
      });
      const lines = built?.draft.ingredients ?? [];
      expect(lines[3]).toMatchObject({
        name: 'Thym',
        quantity: 2,
        unit: Unit.CUILLERE_A_CAFE,
      });
      expect(lines[4]).toMatchObject({ name: 'Muscade', quantity: null });
    });
  });

  describe('rapprochement du catalogue', () => {
    it('ne rapproche que les ingrédients du catalogue reçu (jamais ceux d’un autre utilisateur)', () => {
      // L'appelant ne passe que les ingrédients de l'utilisateur connecté : un
      // ingrédient d'un autre utilisateur n'y figure pas, donc rien n'est rapproché.
      const built = draftFromFixture('recette-simple.html', []);
      expect(built?.draft.ingredients.every((l) => l.toCreate)).toBe(true);
      expect(
        built?.draft.ingredients.every((l) => l.ingredientId === null),
      ).toBe(true);
    });

    it('rapproche sans tenir compte de la casse, des accents ni du pluriel', () => {
      const built = draftFromFixture('recette-simple.html', [
        catalogEntry('id-oeuf', 'oeuf', Unit.PIECE),
        catalogEntry('id-farine', 'FARINE', Unit.G),
      ]);
      const byName = Object.fromEntries(
        (built?.draft.ingredients ?? []).map((l) => [l.name, l.ingredientId]),
      );
      expect(byName['Œufs']).toBe('id-oeuf');
      expect(byName['Farine']).toBe('id-farine');
    });

    it('avertit d’une unité sans équivalent avec celle de l’ingrédient, sans convertir', () => {
      const built = draftFromFixture('recette-simple.html', [
        catalogEntry('id-farine', 'Farine', Unit.ML),
      ]);
      const farine = built?.draft.ingredients[0];
      expect(farine).toMatchObject({
        ingredientId: 'id-farine',
        quantity: 200,
        unit: Unit.G,
        unitMismatch: true,
      });
      expect(built?.warnings).toContain(
        "Unité à vérifier pour « Farine » : « g » n'est pas convertible vers l'unité de l'ingrédient (ml).",
      );
    });

    it('n’avertit pas dans la même famille (g et kg)', () => {
      const built = draftFromFixture('recette-simple.html', [
        catalogEntry('id-farine', 'Farine', Unit.KG),
      ]);
      expect(built?.draft.ingredients[0].unitMismatch).toBe(false);
    });

    it('n’avertit pas quand l’équivalence ingrédient relie poids et volume', () => {
      const built = draftFromFixture('recette-simple.html', [
        catalogEntry('id-farine', 'Farine', Unit.ML, 10),
      ]);
      expect(built?.draft.ingredients[0].unitMismatch).toBe(false);
    });
  });

  describe('contenu inexploitable', () => {
    it('renvoie null sans ingrédient ni étape', () => {
      expect(
        buildRecipeDraft(
          { '@type': 'Recipe', name: 'Vide' },
          'https://a.fr',
          [],
        ),
      ).toBeNull();
    });

    it('accepte une recette avec des étapes seules et avertit', () => {
      const built = buildRecipeDraft(
        { '@type': 'Recipe', name: 'Étapes', recipeInstructions: ['Cuire'] },
        'https://a.fr',
        [],
      );
      expect(built?.draft.ingredients).toEqual([]);
      expect(built?.warnings).toContain(
        "Aucun ingrédient n'a été trouvé dans la page.",
      );
    });

    it('laisse un titre vide avec un avertissement quand le nom est absent', () => {
      const built = buildRecipeDraft(
        { '@type': 'Recipe', recipeIngredient: ['2 œufs'] },
        'https://a.fr',
        [],
      );
      expect(built?.draft.title).toBe('');
      expect(built?.warnings[0]).toContain('titre');
    });

    it('ignore les valeurs d’un mauvais type sans planter', () => {
      const built = buildRecipeDraft(
        {
          '@type': 'Recipe',
          name: 42,
          description: { a: 1 },
          recipeYield: { value: 4 },
          prepTime: 15,
          cookTime: ['PT5M'],
          recipeIngredient: [1, null, { text: 'x' }, '2 œufs', ''],
          recipeInstructions: 12,
        },
        'https://a.fr',
        [],
      );
      expect(built?.draft).toEqual({
        title: '',
        ingredients: [
          expect.objectContaining({ name: 'Œufs', quantity: 2 }),
        ] as unknown[],
        steps: [],
        sourceUrl: 'https://a.fr',
      });
    });

    it('signale les lignes d’ingrédient illisibles ignorées', () => {
      const built = buildRecipeDraft(
        { '@type': 'Recipe', name: 'A', recipeIngredient: ['200 g', '2 œufs'] },
        'https://a.fr',
        [],
      );
      expect(built?.warnings).toContain(
        "Une ligne d'ingrédient illisible a été ignorée.",
      );
    });
  });

  describe('assainissement', () => {
    it('retire script et balisage du titre, de la description, des étapes et des ingrédients', () => {
      const built = buildRecipeDraft(
        {
          '@type': 'Recipe',
          name: '<b>tarte</b><script>alert(1)</script>',
          description: '<img src=x onerror=alert(1)>Bonne <i>tarte</i>',
          recipeIngredient: ['2 <b>œufs</b>', '<script>x</script>sel'],
          recipeInstructions: ['Cuire <script>alert(1)</script>la tarte'],
        },
        'https://a.fr',
        [],
      );
      const json = JSON.stringify(built);
      expect(json).not.toMatch(/<|alert|onerror/i);
      expect(built?.draft.title).toBe('Tarte');
      expect(built?.draft.description).toBe('Bonne tarte');
    });

    it('rend un brouillon en forme NFC, sans caractère de contrôle, identique après @Sanitize() (#140)', () => {
      const built = buildRecipeDraft(
        {
          '@type': 'Recipe',
          name: 'cre\u0300me bru\u0302le\u0301e\u0000',
          description: 'Un dessert\u200B de re\u0301ve',
          recipeIngredient: ['2 e\u0301chalotes', 'cre\u0300me fra\u0000iche'],
          recipeInstructions: ['Cuire a\u0300 feu doux\u0085'],
        },
        'https://a.fr',
        [],
      );
      const draft = built?.draft;
      expect(draft?.title).toBe('Crème brûlée');
      expect(draft?.description).toBe('Un dessert de réve');
      expect(draft?.ingredients.map((i) => i.name)).toEqual([
        'Échalotes',
        'Crème fra iche',
      ]);
      expect(draft?.steps[0].instruction).toBe('Cuire à feu doux');
      const texts = [
        draft?.title,
        draft?.description,
        ...(draft?.ingredients.map((i) => i.name) ?? []),
        draft?.steps[0].instruction,
      ];
      for (const text of texts) {
        expect(text).toBe(text?.normalize('NFC'));
        expect(sanitizeText(text ?? '')).toBe(text);
      }
    });

    it('borne le titre, la description et l’étape', () => {
      const built = buildRecipeDraft(
        {
          '@type': 'Recipe',
          name: 'a'.repeat(500),
          description: 'b'.repeat(5000),
          recipeInstructions: ['c'.repeat(5000)],
        },
        'https://a.fr',
        [],
      );
      expect(built?.draft.title).toHaveLength(200);
      expect(built?.draft.description).toHaveLength(2000);
      expect(built?.draft.steps[0].instruction).toHaveLength(2000);
    });
  });

  describe('bornes', () => {
    it('tronque à 100 ingrédients et avertit', () => {
      const built = buildRecipeDraft(
        {
          '@type': 'Recipe',
          name: 'Énorme',
          recipeIngredient: Array.from(
            { length: 130 },
            (_, i) => `${i + 1} g d'ingrédient ${i}`,
          ),
        },
        'https://a.fr',
        [],
      );
      expect(built?.draft.ingredients).toHaveLength(100);
      expect(built?.warnings).toContain(
        'La page compte plus de 100 ingrédients : seuls les 100 premiers sont conservés.',
      );
    });

    it('accepte exactement 100 ingrédients sans avertissement de troncature', () => {
      const built = buildRecipeDraft(
        {
          '@type': 'Recipe',
          name: 'Juste',
          recipeIngredient: Array.from(
            { length: 100 },
            (_, i) => `ingrédient ${i}`,
          ),
          recipeInstructions: ['Cuire'],
        },
        'https://a.fr',
        [],
      );
      expect(built?.draft.ingredients).toHaveLength(100);
      expect(built?.warnings.some((w) => w.includes('plus de 100'))).toBe(
        false,
      );
    });

    it('tronque à 100 étapes et avertit', () => {
      const built = buildRecipeDraft(
        {
          '@type': 'Recipe',
          name: 'Longue',
          recipeInstructions: Array.from(
            { length: 120 },
            (_, i) => `Étape ${i}`,
          ),
        },
        'https://a.fr',
        [],
      );
      expect(built?.draft.steps).toHaveLength(100);
      expect(built?.draft.steps[99].stepOrder).toBe(100);
      expect(built?.warnings).toContain(
        'La page compte plus de 100 étapes : seules les 100 premières sont conservées.',
      );
    });
  });

  describe('sourceUrl', () => {
    const recipe = {
      '@type': 'Recipe',
      name: 'A',
      recipeIngredient: ['2 œufs'],
    };

    it('reprend l’adresse finale telle quelle quand elle est valide', () => {
      const url = 'https://exemple.fr/r?a=1&b=2#etapes';
      expect(buildRecipeDraft(recipe, url, [])?.draft.sourceUrl).toBe(url);
    });

    it.each([
      ['javascript:alert(1)'],
      ['ftp://exemple.fr'],
      ['https://user:pass@exemple.fr'],
      ['https://exemple.fr/a b'],
      [`https://exemple.fr/${'a'.repeat(2100)}`],
      [''],
    ])('omet l’adresse refusée par IsHttpUrl : %j', (url) => {
      expect(buildRecipeDraft(recipe, url, [])?.draft).not.toHaveProperty(
        'sourceUrl',
      );
    });
  });

  describe('format de CreateRecipeDto', () => {
    it('produit des étapes et des lignes acceptées par CreateRecipeDto une fois les ingrédients créés', async () => {
      const farineId = '11111111-1111-4111-8111-111111111111';
      const built = draftFromFixture('recette-simple.html', [
        catalogEntry(farineId, 'Farine', Unit.G),
      ]);
      if (!built) throw new Error('brouillon attendu');
      const { draft } = built;
      // L'écran de relecture (et la confirmation, #88) fournit un identifiant
      // aux ingrédients « à créer » : le reste du brouillon est repris tel quel.
      const ingredients = draft.ingredients.map((line, i) => ({
        ingredientId:
          line.ingredientId ?? `00000000-0000-4000-8000-00000000000${i}`,
        quantity: line.quantity,
        unit: line.unit,
      }));
      const dto = plainToInstance(CreateRecipeDto, {
        title: draft.title,
        description: draft.description,
        servings: draft.servings,
        prepTimeMin: draft.prepTimeMin,
        cookTimeMin: draft.cookTimeMin,
        sourceUrl: draft.sourceUrl,
        ingredients,
        steps: draft.steps,
      });
      expect(await validate(dto, { whitelist: true })).toEqual([]);
    });
  });
});
