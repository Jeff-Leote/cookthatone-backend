import 'reflect-metadata';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { FindRecipesQueryDto } from './find-recipes-query.dto';

async function check(plain: object) {
  const dto = plainToInstance(FindRecipesQueryDto, plain);
  const errors = await validate(dto, { whitelist: true });
  return {
    dto,
    messages: errors.flatMap((error) => Object.values(error.constraints ?? {})),
  };
}

describe('FindRecipesQueryDto : recherche (#140)', () => {
  it('laisse un texte normal inchangé, espaces et casse compris', async () => {
    const { dto, messages } = await check({ search: '  Tarte  aux POMMES ' });
    expect(messages).toEqual([]);
    expect(dto.search).toBe('  Tarte  aux POMMES ');
  });

  it('accepte une recherche absente avec les valeurs par défaut', async () => {
    const { dto, messages } = await check({});
    expect(messages).toEqual([]);
    expect(dto.search).toBeUndefined();
    expect(dto.page).toBe(1);
    expect(dto.limit).toBe(20);
  });

  it('retire le caractère nul et les contrôles : la valeur n’atteint jamais la base', async () => {
    const { dto, messages } = await check({
      search: 'po\u0000m\u0085me\u200B',
    });
    expect(messages).toEqual([]);
    expect(dto.search).toBe('pomme');
  });

  it('met la recherche en forme NFC : les deux écritures d’un accent sont la même', async () => {
    const composee = await check({ search: 'crème' });
    const decomposee = await check({ search: 'cre\u0300me' });
    expect(decomposee.dto.search).toBe('crème');
    expect(decomposee.dto.search).toBe(composee.dto.search);
  });

  it('ne retire ni le balisage ni les espaces : seule la normalisation s’applique', async () => {
    const { dto } = await check({ search: '5 < 6' });
    expect(dto.search).toBe('5 < 6');
  });

  it('une recherche faite de contrôles devient vide (aucun filtre)', async () => {
    const { dto, messages } = await check({ search: '\u0000\u200B' });
    expect(messages).toEqual([]);
    expect(dto.search).toBe('');
  });

  it('mesure la longueur après normalisation : 100 paires lettre + accent acceptées, 101 refusées', async () => {
    const dans = await check({ search: 'e\u0301'.repeat(100) });
    expect(dans.messages).toEqual([]);
    const hors = await check({ search: 'e\u0301'.repeat(101) });
    expect(hors.messages).toEqual([
      'La recherche ne peut pas dépasser 100 caractères',
    ]);
    const avecNul = await check({ search: `${'a'.repeat(100)}\u0000` });
    expect(avecNul.messages).toEqual([]);
  });

  it('garde les messages existants pour une valeur invalide', async () => {
    const { messages } = await check({ search: 42 });
    expect(messages).toContain(
      'La recherche doit être une chaîne de caractères',
    );
    const long = await check({ search: 'a'.repeat(101) });
    expect(long.messages).toEqual([
      'La recherche ne peut pas dépasser 100 caractères',
    ]);
  });
});
