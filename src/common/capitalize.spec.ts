import { capitalizeFirst } from './capitalize';

describe('capitalizeFirst', () => {
  it.each([
    ['crêpes maison', 'Crêpes maison'],
    ['Ail', 'Ail'],
    ['éclair', 'Éclair'],
    ['œufs', 'Œufs'],
    ['ÿ', 'Ÿ'],
  ])('met la première lettre de %j en majuscule : %j', (input, expected) => {
    expect(capitalizeFirst(input)).toBe(expected);
  });

  it('laisse le reste du texte tel quel', () => {
    expect(capitalizeFirst('pâte à CRÊPES')).toBe('Pâte à CRÊPES');
    expect(capitalizeFirst('sauce BBQ')).toBe('Sauce BBQ');
  });

  it.each(['3 chocolats', '« Tarte »', '-x', '(sans sucre)'])(
    'ne change rien quand le texte commence par un chiffre ou un signe : %j',
    (input) => {
      expect(capitalizeFirst(input)).toBe(input);
    },
  );

  it('retire les espaces de début et de fin et réduit les espaces internes', () => {
    expect(capitalizeFirst('  crêpes   maison \t')).toBe('Crêpes maison');
    expect(capitalizeFirst('pâte\n\nà  crêpes')).toBe('Pâte à crêpes');
  });

  it('renvoie une chaîne vide pour une chaîne vide ou faite d’espaces', () => {
    expect(capitalizeFirst('')).toBe('');
    expect(capitalizeFirst('   \t ')).toBe('');
  });

  it('traite le premier point de code, pas la première unité UTF-16', () => {
    // Lettre déséret (U+10428) : deux unités UTF-16, majuscule U+10400.
    expect(capitalizeFirst('\u{10428}bc')).toBe('\u{10400}bc');
    // Emoji en première position : aucun changement, aucun plantage.
    expect(capitalizeFirst('😀 salade')).toBe('😀 salade');
    // Unité de substitution isolée : retirée, aucun plantage.
    expect(capitalizeFirst('\uD83Dx')).toBe('X');
  });

  it('n’élargit pas « ß » ni « ﬁ » (« SS » et « FI » en majuscule)', () => {
    expect(capitalizeFirst('ßa')).toBe('ßa');
    expect(capitalizeFirst('\uFB01nale')).toBe('\uFB01nale');
  });

  it('est idempotente', () => {
    const once = capitalizeFirst('  œufs   durs ');
    expect(capitalizeFirst(once)).toBe(once);
  });

  describe('forme NFC et caractères de contrôle (#140)', () => {
    it('donne le même texte pour les deux écritures d’un accent', () => {
      expect(capitalizeFirst('cre\u0300me')).toBe('Crème');
      expect(capitalizeFirst('crème')).toBe('Crème');
      expect(capitalizeFirst('e\u0301clair')).toBe('Éclair');
    });

    it('renvoie toujours un texte en forme NFC', () => {
      for (const texte of ['e\u0301e\u0301', 'a\u0308\u0301', '\u212Aelvin']) {
        const r = capitalizeFirst(texte);
        expect(r).toBe(r.normalize('NFC'));
      }
    });

    it('retire les caractères de contrôle et les invisibles', () => {
      expect(capitalizeFirst('a\u0000b')).toBe('Ab');
      expect(capitalizeFirst('  fa\u0085rine\u200B  ')).toBe('Farine');
      expect(capitalizeFirst('\u0000\u200B')).toBe('');
    });

    it('compose un accent séparé de sa lettre par un invisible retiré', () => {
      expect(capitalizeFirst('e\u200B\u0301cole')).toBe('École');
    });

    it('n’applique pas NFKC : ligature et exposant restent', () => {
      expect(capitalizeFirst('m\u00B2')).toBe('M\u00B2');
      expect(capitalizeFirst('\uFB01nale')).toBe('\uFB01nale');
    });

    it('garde intact un emoji composé', () => {
      expect(capitalizeFirst('famille 👨\u200D👩\u200D👧')).toBe(
        'Famille 👨\u200D👩\u200D👧',
      );
    });

    it('reste idempotente après normalisation', () => {
      const once = capitalizeFirst('  e\u0301clair\u0000   au  che\u0300re ');
      expect(capitalizeFirst(once)).toBe(once);
    });
  });
});
