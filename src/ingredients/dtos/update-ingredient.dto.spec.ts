import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { MAX_INGREDIENT_NAME_LENGTH } from '../../common/limits';
import { UpdateIngredientDto } from './update-ingredient.dto';

async function check(plain: object) {
  const dto = plainToInstance(UpdateIngredientDto, plain);
  const errors = await validate(dto, { whitelist: true });
  return {
    dto,
    messages: errors.flatMap((error) => Object.values(error.constraints ?? {})),
  };
}

describe('UpdateIngredientDto : nom (#135)', () => {
  it('accepte une modification sans nom', async () => {
    const { dto, messages } = await check({ defaultUnit: 'KG' });
    expect(messages).toEqual([]);
    expect(dto.name).toBeUndefined();
  });

  it('accepte un nom null : ignoré, comme les autres champs facultatifs', async () => {
    const { dto, messages } = await check({ name: null });
    expect(messages).toEqual([]);
    expect(dto.name).toBeNull();
  });

  it('nettoie le balisage puis met la première lettre en majuscule', async () => {
    const { dto, messages } = await check({ name: '  <b>farine</b>  de blé ' });
    expect(messages).toEqual([]);
    expect(dto.name).toBe('Farine de blé');
  });

  it('accepte exactement 120 caractères', async () => {
    const { messages } = await check({
      name: 'a'.repeat(MAX_INGREDIENT_NAME_LENGTH),
    });
    expect(messages).toEqual([]);
  });

  it('refuse 121 caractères avec le message français', async () => {
    const { messages } = await check({
      name: 'a'.repeat(MAX_INGREDIENT_NAME_LENGTH + 1),
    });
    expect(messages).toEqual(['Le nom ne peut pas dépasser 120 caractères']);
  });

  it('mesure la longueur après nettoyage (balisage et espaces non comptés)', async () => {
    const { messages } = await check({
      name: `  <i>${'a'.repeat(MAX_INGREDIENT_NAME_LENGTH)}</i>  `,
    });
    expect(messages).toEqual([]);
  });

  it('refuse un nom vide ou fait d’espaces', async () => {
    for (const name of ['', '   ', '<b></b>']) {
      const { messages } = await check({ name });
      expect(messages).toEqual(['Le nom est requis']);
    }
  });

  it('refuse un nom qui n’est pas une chaîne', async () => {
    const { messages } = await check({ name: 42 });
    expect(messages).toContain('Le nom doit être une chaîne de caractères');
  });
});
