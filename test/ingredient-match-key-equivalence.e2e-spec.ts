import { ConfigModule } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { Client } from 'pg';
import { normalizeIngredientName } from '../src/recipe-import/parsers/catalog-matcher';

// Les deux écritures de la règle « même ingrédient » doivent rester identiques :
// `normalizeIngredientName` (rapprochement du catalogue à l'import) et la fonction
// SQL `ingredient_match_key` (index unique des ingrédients, #145). Si l'une change
// sans l'autre, l'import croirait un nom nouveau alors que la base le refuse (409
// inattendu), ou l'inverse. Corpus fixe et lisible ; tout caractère non ASCII est
// écrit par son point de code.
const NBSP = '\u00a0';
const POMME = String.fromCodePoint(0x1f34e);

interface Case {
  label: string;
  name: string;
  /** Clé attendue, écrite en clair pour qu'un échec soit lisible. */
  key?: string;
}

const CASES: Case[] = [
  { label: 'Oeuf', name: 'Oeuf', key: 'oeuf' },
  { label: 'ligature majuscule', name: 'Œuf', key: 'oeuf' },
  { label: 'ligature minuscule au pluriel', name: 'œufs', key: 'oeuf' },
  { label: 'ligature ae', name: 'Cræme', key: 'craeme' },
  { label: 'accent grave composé', name: 'Crème', key: 'creme' },
  { label: 'accent grave décomposé', name: 'Cre\u0300me', key: 'creme' },
  { label: 'sans accent', name: 'Creme', key: 'creme' },
  { label: 'pluriel simple', name: 'Tomates', key: 'tomate' },
  {
    label: 'pluriel mot à mot',
    name: 'Pommes de terre',
    key: 'pomme de terre',
  },
  { label: 'mot de 4 lettres en s', name: 'Pois', key: 'poi' },
  { label: 'mot de 3 lettres en s', name: 'Ris', key: 'ris' },
  { label: 'tréma', name: 'Maïs', key: 'mai' },
  { label: 'Anis', name: 'Anis', key: 'ani' },
  { label: 'pluriel en x', name: 'Choux', key: 'chou' },
  {
    label: 'sigma final majuscule',
    name: '\u039f\u0394\u039f\u03a3',
    key: '\u03bf\u03b4\u03bf\u03c2',
  },
  {
    label: 'espace insécable',
    name: `Pommes${NBSP}de${NBSP}terre`,
    key: 'pomme de terre',
  },
  {
    label: 'espaces multiples et tabulation',
    name: '  Pommes   de \t terre  ',
    key: 'pomme de terre',
  },
  { label: 'apostrophe typographique', name: 'l\u2019ail', key: "l'ail" },
  { label: 'apostrophe droite', name: "l'ail", key: "l'ail" },
  // Un caractère hors plan de base (ici une pomme, U+1F34E) compte pour 2 en
  // JavaScript : pomme + s fait 3 unités (le s reste), deux pommes + s en font 5
  // (le s part).
  { label: 'hors plan de base, 3 unités', name: `${POMME}s`, key: `${POMME}s` },
  {
    label: 'hors plan de base, 5 unités',
    name: `${POMME}${POMME}s`,
    key: `${POMME}${POMME}`,
  },
  {
    label: '120 caractères',
    name: `${'a'.repeat(119)}s`,
    key: 'a'.repeat(119),
  },
];

describe('ingredient_match_key et normalizeIngredientName (e2e)', () => {
  let client: Client;

  beforeAll(async () => {
    // Charge l'environnement comme l'application, sans la démarrer.
    const module = await Test.createTestingModule({
      imports: [ConfigModule.forRoot({ isGlobal: true })],
    }).compile();
    await module.close();
    client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
  });

  afterAll(async () => {
    await client.end();
  });

  const sqlKey = async (name: string): Promise<string> => {
    const res = await client.query<{ key: string }>(
      'SELECT public.ingredient_match_key($1::text) AS key',
      [name],
    );
    return res.rows[0].key;
  };

  it('la fonction SQL existe (migration 20261228120000 jouée)', async () => {
    const res = await client.query<{ n: string }>(
      "SELECT count(*) AS n FROM pg_proc WHERE proname = 'ingredient_match_key'",
    );
    expect(Number(res.rows[0].n)).toBe(1);
  });

  it('le nom de 120 caractères du corpus mesure bien 120', () => {
    expect(`${'a'.repeat(119)}s`).toHaveLength(120);
  });

  it.each(CASES)(
    'même clé en SQL et en TypeScript : $label',
    async ({ name, key }) => {
      const typescript = normalizeIngredientName(name);
      const sql = await sqlKey(name);

      expect(sql).toBe(typescript);
      if (key !== undefined) expect(typescript).toBe(key);
    },
  );

  it('les quasi-doublons du corpus ont la même clé des deux côtés', async () => {
    // Une seule connexion : les requêtes partent l'une après l'autre.
    const keysOf = async (names: string[]) => {
      const keys: string[] = [];
      for (const name of names) keys.push(await sqlKey(name));
      return keys;
    };

    const eggs = ['Oeuf', '\u0152uf', '\u0153ufs'];
    expect(new Set(await keysOf(eggs)).size).toBe(1);
    expect(new Set(eggs.map(normalizeIngredientName)).size).toBe(1);

    const creme = ['Creme', 'Cr\u00e8me', 'Cre\u0300me'];
    expect(new Set(await keysOf(creme)).size).toBe(1);
    expect(new Set(creme.map(normalizeIngredientName)).size).toBe(1);
  });
});
