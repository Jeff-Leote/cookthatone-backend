import { plainToInstance } from 'class-transformer';
import { validate, type ValidationError } from 'class-validator';
import {
  ConfirmImportDto,
  INGREDIENT_REFERENCE_MESSAGES,
} from './confirm-import.dto';

const ID = '123e4567-e89b-42d3-a456-426614174000';

const validBody = () => ({
  title: 'Tarte aux pommes',
  ingredients: [
    { ingredientId: ID, quantity: 200, unit: 'G' },
    { name: 'Beurre', quantity: 1, unit: 'PIECE' },
  ],
});

function instance(body: unknown): ConfirmImportDto {
  return plainToInstance(ConfirmImportDto, body);
}

function messages(errors: ValidationError[]): string[] {
  return errors.flatMap((error) => [
    ...Object.values(error.constraints ?? {}),
    ...messages(error.children ?? []),
  ]);
}

async function errorsFor(body: unknown): Promise<string[]> {
  return messages(await validate(instance(body), { whitelist: true }));
}

function withLine(line: Record<string, unknown>) {
  return { ...validBody(), ingredients: [line] };
}

describe('ConfirmImportDto', () => {
  it('accepte un brouillon complet', async () => {
    const body = {
      ...validBody(),
      description: 'Une tarte.',
      servings: 6,
      prepTimeMin: 20,
      cookTimeMin: 45,
      sourceUrl: 'https://exemple.fr/tarte?a=1&b=2',
      steps: [
        { stepOrder: 1, instruction: 'Étaler la pâte.' },
        { stepOrder: 2, instruction: 'Cuire.' },
      ],
    };

    expect(await errorsFor(body)).toEqual([]);
  });

  it('accepte un brouillon minimal (titre et une ligne)', async () => {
    expect(
      await errorsFor(withLine({ name: 'Sel', quantity: 1, unit: 'G' })),
    ).toEqual([]);
  });

  it('retire les champs propres à l’aperçu et ceux en trop (whitelist)', async () => {
    const dto = instance({
      ...validBody(),
      userId: 'autre',
      ingredients: [
        {
          ingredientId: ID,
          quantity: 200,
          unit: 'G',
          rawText: '200 g de farine',
          toCreate: false,
          unitMismatch: false,
          name: null,
        },
      ],
    });
    await validate(dto, { whitelist: true });

    const line = dto.ingredients[0] as unknown as Record<string, unknown>;
    expect(line.rawText).toBeUndefined();
    expect(line.toCreate).toBeUndefined();
    expect(line.unitMismatch).toBeUndefined();
    expect((dto as unknown as Record<string, unknown>).userId).toBeUndefined();
  });

  describe('un identifiant ou un nom, jamais les deux ni aucun', () => {
    it('refuse les deux ensemble', async () => {
      const errors = await errorsFor(
        withLine({ ingredientId: ID, name: 'Farine', quantity: 1, unit: 'G' }),
      );
      expect(errors).toEqual([INGREDIENT_REFERENCE_MESSAGES.both]);
    });

    it('refuse une ligne sans identifiant ni nom', async () => {
      const errors = await errorsFor(withLine({ quantity: 1, unit: 'G' }));
      expect(errors).toEqual([INGREDIENT_REFERENCE_MESSAGES.neither]);
    });

    it('lit null comme absent (brouillon de l’aperçu)', async () => {
      expect(
        await errorsFor(
          withLine({
            ingredientId: null,
            name: 'Lait',
            quantity: 1,
            unit: 'L',
          }),
        ),
      ).toEqual([]);
      expect(
        await errorsFor(
          withLine({ ingredientId: ID, name: null, quantity: 1, unit: 'G' }),
        ),
      ).toEqual([]);
      expect(
        await errorsFor(
          withLine({ ingredientId: null, name: null, quantity: 1, unit: 'G' }),
        ),
      ).toEqual([INGREDIENT_REFERENCE_MESSAGES.neither]);
    });

    it.each([['pas-un-uuid'], [42], ['123e4567-e89b-12d3-a456-426614174000']])(
      'refuse l’identifiant %j',
      async (ingredientId) => {
        const errors = await errorsFor(
          withLine({ ingredientId, quantity: 1, unit: 'G' }),
        );
        expect(errors).toEqual([INGREDIENT_REFERENCE_MESSAGES.invalidId]);
      },
    );

    it.each([[''], ['   '], [42], ['a'.repeat(121)]])(
      'refuse le nom %j',
      async (name) => {
        const errors = await errorsFor(
          withLine({ name, quantity: 1, unit: 'G' }),
        );
        expect(errors.length).toBeGreaterThan(0);
        for (const message of errors) expect(message).toMatch(/^Le nom /);
      },
    );
  });

  it('assainit le nom puis lui met une majuscule initiale (120 caractères au plus)', async () => {
    const dto = instance(
      withLine({ name: '  <b>farine</b>   de blé ', quantity: 1, unit: 'G' }),
    );
    expect(await validate(dto, { whitelist: true })).toEqual([]);
    expect(dto.ingredients[0].name).toBe('Farine de blé');

    expect(
      await errorsFor(
        withLine({ name: 'a'.repeat(120), quantity: 1, unit: 'G' }),
      ),
    ).toEqual([]);
  });

  it.each([[0], [-1], ['2'], [null], [Number.NaN]])(
    'refuse la quantité %j',
    async (quantity) => {
      const errors = await errorsFor(
        withLine({ name: 'Sel', quantity, unit: 'G' }),
      );
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.join(' ')).toMatch(/quantité/);
    },
  );

  it.each([[1_000_001], [1e308], [Number.POSITIVE_INFINITY]])(
    'refuse la quantité %j au-dessus du plafond de 1 000 000',
    async (quantity) => {
      const errors = await errorsFor(
        withLine({ name: 'Sel', quantity, unit: 'G' }),
      );
      expect(errors.length).toBeGreaterThan(0);
      expect(errors.join(' ')).toMatch(/quantité/);
    },
  );

  it.each([[0.0001], [1], [1_000_000]])(
    'accepte la quantité %j (jusqu’au plafond inclus)',
    async (quantity) => {
      expect(
        await errorsFor(withLine({ name: 'Sel', quantity, unit: 'G' })),
      ).toEqual([]);
    },
  );

  it('refuse une quantité absente', async () => {
    expect(
      (await errorsFor(withLine({ name: 'Sel', unit: 'G' }))).join(),
    ).toMatch(/quantité/);
  });

  it.each([['LITRE'], ['g'], [null], [undefined], [3]])(
    'refuse l’unité %j hors de l’énumération',
    async (unit) => {
      expect(
        await errorsFor(withLine({ name: 'Sel', quantity: 1, unit })),
      ).toEqual(["L'unité n'est pas valide"]);
    },
  );

  describe('titre, texte et bornes', () => {
    it('met une majuscule initiale au titre et assainit les textes', async () => {
      const dto = instance({
        ...validBody(),
        title: '  <i>crêpes</i> maison ',
        description: '<script>x</script>Douce',
        steps: [{ stepOrder: 1, instruction: '<b>Mélanger</b>' }],
      });
      expect(await validate(dto, { whitelist: true })).toEqual([]);
      expect(dto.title).toBe('Crêpes maison');
      expect(dto.description).not.toMatch(/[<>]/);
      expect(dto.steps?.[0].instruction).toBe('Mélanger');
    });

    it.each([
      ['un titre vide', { title: '' }],
      ['un titre d’espaces', { title: '   ' }],
      ['un titre trop long', { title: 'a'.repeat(201) }],
      ['un titre absent', { title: undefined }],
      ['une description trop longue', { description: 'a'.repeat(2001) }],
      ['une description nulle', { description: null }],
      ['un nombre de portions nul', { servings: 0 }],
      ['trop de portions', { servings: 501 }],
      ['des portions décimales', { servings: 2.5 }],
      ['une durée négative', { prepTimeMin: -1 }],
      ['une durée de cuisson décimale', { cookTimeMin: 1.5 }],
      ['une durée de plus de 30 jours', { cookTimeMin: 60 * 24 * 30 + 1 }],
      ['des portions nulles (null)', { servings: null }],
    ])('refuse %s', async (_label, patch) => {
      expect(
        (await errorsFor({ ...validBody(), ...patch })).length,
      ).toBeGreaterThan(0);
    });

    it.each([
      [{ title: 'a'.repeat(200) }],
      [{ description: 'a'.repeat(2000) }],
      [{ servings: 500 }],
      [{ prepTimeMin: 0, cookTimeMin: 60 * 24 * 30 }],
    ])('accepte la borne %j', async (patch) => {
      expect(await errorsFor({ ...validBody(), ...patch })).toEqual([]);
    });
  });

  describe('adresse source', () => {
    it.each([
      ['javascript:alert(1)'],
      ['exemple.fr/recette'],
      ['ftp://exemple.fr'],
      ['https://user:pass@exemple.fr'],
      ['https://exemple.fr/a b'],
      [''],
      [null],
      [42],
      [`https://exemple.fr/${'a'.repeat(2048)}`],
    ])('refuse %j avec le message en français', async (sourceUrl) => {
      const errors = await errorsFor({ ...validBody(), sourceUrl });
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain(
        "L'adresse de la source doit être une URL http ou https valide",
      );
    });

    it('accepte une adresse http ou https', async () => {
      expect(
        await errorsFor({ ...validBody(), sourceUrl: 'http://exemple.fr/r' }),
      ).toEqual([]);
    });
  });

  describe('listes', () => {
    const line = { name: 'Sel', quantity: 1, unit: 'G' };

    it('exige au moins un ingrédient et au plus 100', async () => {
      expect(await errorsFor({ title: 'T', ingredients: [] })).toEqual([
        'La recette doit avoir au moins un ingrédient',
      ]);
      expect(await errorsFor({ title: 'T' })).not.toEqual([]);
      expect(
        await errorsFor({
          title: 'T',
          ingredients: Array.from({ length: 100 }, () => line),
        }),
      ).toEqual([]);
      expect(
        await errorsFor({
          title: 'T',
          ingredients: Array.from({ length: 101 }, () => line),
        }),
      ).toEqual(['La recette ne peut pas avoir plus de 100 ingrédients']);
    });

    it('accepte 0 à 100 étapes, refuse la 101e', async () => {
      const step = (n: number) => ({ stepOrder: n, instruction: 'Cuire' });
      expect(await errorsFor({ ...validBody(), steps: [] })).toEqual([]);
      expect(
        await errorsFor({
          ...validBody(),
          steps: Array.from({ length: 100 }, (_, i) => step(i + 1)),
        }),
      ).toEqual([]);
      expect(
        await errorsFor({
          ...validBody(),
          steps: Array.from({ length: 101 }, () => step(1)),
        }),
      ).toEqual(['La recette ne peut pas avoir plus de 100 étapes']);
    });

    it.each([
      [{ stepOrder: 0, instruction: 'x' }],
      [{ stepOrder: 1.5, instruction: 'x' }],
      [{ stepOrder: 101, instruction: 'x' }],
      [{ stepOrder: 1, instruction: '' }],
      [{ stepOrder: 1, instruction: '   ' }],
      [{ stepOrder: 1, instruction: 'a'.repeat(2001) }],
      [{ stepOrder: 1 }],
    ])('refuse l’étape %j', async (step) => {
      expect(
        (await errorsFor({ ...validBody(), steps: [step] })).length,
      ).toBeGreaterThan(0);
    });
  });

  describe('forme NFC et caractères de contrôle (#140)', () => {
    it('donne le même titre, le même nom et la même étape pour les deux écritures d’un accent', () => {
      const dto = instance({
        title: 'cre\u0300me',
        description: 'e\u0301te\u0301',
        ingredients: [{ name: 'e\u0301pinards', quantity: 1, unit: 'G' }],
        steps: [{ stepOrder: 1, instruction: 'Cuire a\u0300 feu doux' }],
      });
      expect(dto.title).toBe('Crème');
      expect(dto.description).toBe('été');
      expect(dto.ingredients[0].name).toBe('Épinards');
      expect(dto.steps?.[0].instruction).toBe('Cuire à feu doux');
    });

    it('nettoie le caractère nul partout et accepte la confirmation', async () => {
      const body = {
        title: 'ta\u0000rte',
        description: 'bonne\u0000',
        ingredients: [{ name: 'fa\u0000rine', quantity: 1, unit: 'G' }],
        steps: [{ stepOrder: 1, instruction: 'Mélanger\u0000' }],
      };
      expect(await errorsFor(body)).toEqual([]);
      const dto = instance(body);
      expect(dto.title).toBe('Tarte');
      expect(dto.description).toBe('bonne');
      expect(dto.ingredients[0].name).toBe('Farine');
      expect(dto.steps?.[0].instruction).toBe('Mélanger');
    });

    it.each([
      ['un titre', { title: '\u0000' }],
      ['un titre d’invisibles hors liste', { title: '\u00AD\u2800\u3164' }],
      [
        'un nom d’ingrédient',
        withLine({ name: '\u0000', quantity: 1, unit: 'G' }),
      ],
      ['une étape', { steps: [{ stepOrder: 1, instruction: '\u0000\u200B' }] }],
      [
        'une étape de substituts isolés et d’invisibles hors liste',
        { steps: [{ stepOrder: 1, instruction: '\uD800\u034F\uFE00' }] },
      ],
    ])(
      'refuse %s fait seulement de caractères de contrôle',
      async (_nom, partiel) => {
        expect(
          (await errorsFor({ ...validBody(), ...partiel })).length,
        ).toBeGreaterThan(0);
      },
    );
  });
});
