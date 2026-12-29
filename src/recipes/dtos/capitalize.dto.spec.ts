import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { CreateIngredientDto } from '../../ingredients/dtos/create-ingredient.dto';
import { CreateRecipeDto } from './create-recipe.dto';
import { UpdateRecipeDto } from './update-recipe.dto';

describe('Majuscule initiale des titres et des noms (B#82)', () => {
  describe('CreateRecipeDto.title', () => {
    it('met une majuscule et normalise les espaces', async () => {
      const dto = plainToInstance(CreateRecipeDto, {
        title: '  crêpes   maison ',
      });
      expect(await validate(dto)).toHaveLength(0);
      expect(dto.title).toBe('Crêpes maison');
    });

    it('retire le balisage avant la majuscule', () => {
      const dto = plainToInstance(CreateRecipeDto, { title: '<b>tarte</b>' });
      expect(dto.title).toBe('Tarte');
    });

    it('ne touche pas à la description', () => {
      const dto = plainToInstance(CreateRecipeDto, {
        title: 'tarte',
        description: 'une tarte  maison',
      });
      expect(dto.description).toBe('une tarte  maison');
    });

    it.each(['', '   '])(
      'refuse le titre %j avec le message existant',
      async (title) => {
        const errors = await validate(
          plainToInstance(CreateRecipeDto, { title }),
        );
        expect(errors).toHaveLength(1);
        expect(errors[0].constraints).toEqual({
          isNotEmpty: 'Le titre est requis',
        });
      },
    );

    it('refuse un titre qui n’est pas une chaîne', async () => {
      const errors = await validate(
        plainToInstance(CreateRecipeDto, { title: 12 }),
      );
      expect(errors[0].constraints).toEqual({
        isString: 'Le titre doit être une chaîne de caractères',
        // Une valeur qui n'est pas une chaîne n'a pas de longueur valide.
        maxLength: 'Le titre ne peut pas dépasser 200 caractères',
      });
    });
  });

  describe('UpdateRecipeDto.title', () => {
    it('met une majuscule à la modification', async () => {
      const dto = plainToInstance(UpdateRecipeDto, { title: ' œufs cocotte ' });
      expect(await validate(dto)).toHaveLength(0);
      expect(dto.title).toBe('Œufs cocotte');
    });

    it('laisse le titre absent absent', async () => {
      const dto = plainToInstance(UpdateRecipeDto, {});
      expect(await validate(dto)).toHaveLength(0);
      expect(dto.title).toBeUndefined();
    });

    it('refuse un titre d’espaces avec le message existant', async () => {
      const errors = await validate(
        plainToInstance(UpdateRecipeDto, { title: '   ' }),
      );
      expect(errors).toHaveLength(1);
      expect(errors[0].constraints).toEqual({
        isNotEmpty: 'Le titre ne peut pas être vide',
      });
    });
  });

  describe('CreateIngredientDto.name', () => {
    const build = (name: unknown) =>
      plainToInstance(CreateIngredientDto, { name, defaultUnit: 'G' });

    it('met une majuscule et normalise les espaces', async () => {
      const dto = build('  farine   de blé ');
      expect(await validate(dto)).toHaveLength(0);
      expect(dto.name).toBe('Farine de blé');
    });

    it('retire le balisage avant la majuscule', () => {
      expect(build('<b>ail</b>').name).toBe('Ail');
    });

    it('refuse un nom vide avec le message existant', async () => {
      const errors = await validate(build('   '));
      expect(errors).toHaveLength(1);
      expect(errors[0].constraints).toEqual({
        isNotEmpty: 'Le nom est requis',
      });
    });
  });

  describe('forme NFC et caractères de contrôle (#140)', () => {
    it('donne le même titre pour les deux écritures d’un accent', () => {
      const composee = plainToInstance(CreateRecipeDto, {
        title: 'crème brûlée',
      });
      const decomposee = plainToInstance(CreateRecipeDto, {
        title: 'cre\u0300me bru\u0302le\u0301e',
      });
      expect(decomposee.title).toBe('Crème brûlée');
      expect(decomposee.title).toBe(composee.title);
    });

    it('donne le même nom d’ingrédient pour les deux écritures d’un accent', () => {
      const composee = plainToInstance(CreateIngredientDto, {
        name: 'épinards',
      });
      const decomposee = plainToInstance(CreateIngredientDto, {
        name: 'e\u0301pinards',
      });
      expect(decomposee.name).toBe('Épinards');
      expect(decomposee.name).toBe(composee.name);
    });

    it('nettoie le caractère nul dans un titre, une description et un nom', () => {
      expect(
        plainToInstance(CreateRecipeDto, { title: 'ta\u0000rte' }).title,
      ).toBe('Tarte');
      expect(
        plainToInstance(CreateRecipeDto, {
          title: 'tarte',
          description: 'une\u0000 tarte\u200B',
        }).description,
      ).toBe('une tarte');
      expect(
        plainToInstance(UpdateRecipeDto, { title: '\u0000ta\u0085rte' }).title,
      ).toBe('Tarte');
      expect(
        plainToInstance(CreateIngredientDto, { name: 'a\u0000b' }).name,
      ).toBe('Ab');
    });

    it('refuse un titre, un nom ou une description faits d’invisibles hors liste', async () => {
      const invisibles = [0x00ad, 0x034f, 0x2800, 0x3164, 0xe0041, 0xfe00]
        .map((code) => String.fromCodePoint(code))
        .join('');
      const titre = await validate(
        plainToInstance(CreateRecipeDto, { title: invisibles }),
      );
      expect(titre[0].constraints).toEqual({
        isNotEmpty: 'Le titre est requis',
      });
      const nom = await validate(
        plainToInstance(CreateIngredientDto, {
          name: `${invisibles}\uD800`,
          defaultUnit: 'G',
        }),
      );
      expect(nom[0].constraints).toEqual({ isNotEmpty: 'Le nom est requis' });
    });

    it('refuse un titre fait seulement de caractères de contrôle', async () => {
      const errors = await validate(
        plainToInstance(CreateRecipeDto, { title: '\u0000\u200B' }),
      );
      expect(errors[0].constraints).toEqual({
        isNotEmpty: 'Le titre est requis',
      });
    });
  });
});
