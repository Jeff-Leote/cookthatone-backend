import { plainToInstance } from 'class-transformer';
import { isWellFormedString } from '../normalize-text';
import { Sanitize, sanitizeText } from './sanitize.decorator';

class Dto {
  @Sanitize()
  value: string;
}

// Ce qu'un navigateur lit comme une balise ou un commentaire : « < » suivi
// d'une lettre, de « ! » ou de « ? », ou « </ » suivi d'une lettre.
const DEBUT_DE_BALISE = /<[A-Za-z!?]|<\/[A-Za-z]/;

// Contrôles et invisibles hors tabulation et retours à la ligne ; le joint de
// largeur nulle (U+200D) n'est admis qu'entre deux emojis (testé à part).
const CONTROLE_INTERDIT =
  /[\p{Cc}\u200B\u200C\u202A-\u202E\u2060\u2066-\u2069\uFEFF]/u;
const CONTROLE_AUTORISE = /[\t\n\r]/g;

// Invisibles ajoutés à la liste de `normalizeText` (#140) : U+FE0F et U+200D
// n'y figurent pas, ils restent admis dans un emoji.
const PLAGES_INVISIBLES: Array<[number, number]> = [
  [0x00ad, 0x00ad],
  [0x034f, 0x034f],
  [0x061c, 0x061c],
  [0x115f, 0x1160],
  [0x180e, 0x180e],
  [0x200e, 0x200f],
  [0x2061, 0x2064],
  [0x2800, 0x2800],
  [0x3164, 0x3164],
  [0xffa0, 0xffa0],
  [0xfff9, 0xfffb],
  [0xfe00, 0xfe0e],
  [0xe0100, 0xe01ef],
];
// Un tag n'est admis que dans l'un des trois drapeaux de région (Angleterre,
// Écosse, Pays de Galles) : drapeau noir, tags de « gbeng », « gbsct » ou
// « gbwls », U+E007F. Tout autre tag restant est une faille.
const DRAPEAU_DE_REGION = new RegExp(
  '\\u{1F3F4}(?:\\u{E0067}\\u{E0062}(?:\\u{E0065}\\u{E006E}\\u{E0067}|\\u{E0073}\\u{E0063}\\u{E0074}|\\u{E0077}\\u{E006C}\\u{E0073}))\\u{E007F}',
  'gu',
);
const enTags = (texte: string): string =>
  Array.from(texte)
    .map((lettre) => String.fromCodePoint(0xe0000 + lettre.charCodeAt(0)))
    .join('');
const TAG_ISOLE = new RegExp('[\\u{E0000}-\\u{E007F}]', 'u');
const contientInvisibleSupplementaire = (texte: string): boolean =>
  TAG_ISOLE.test(texte.replace(DRAPEAU_DE_REGION, '')) ||
  Array.from(texte).some((car) => {
    const code = car.codePointAt(0) ?? 0;
    return PLAGES_INVISIBLES.some(([bas, haut]) => code >= bas && code <= haut);
  });

const nettoyer = (value: string): string =>
  plainToInstance(Dto, { value }).value;

describe('Sanitize', () => {
  it('strips script tags from the value', () => {
    const dto = plainToInstance(Dto, {
      value: '<script>alert(1)</script>Ma recette',
    });
    expect(dto.value).toBe('Ma recette');
  });

  it('strips arbitrary HTML tags and attributes', () => {
    const dto = plainToInstance(Dto, {
      value: '<img src=x onerror=alert(1)>Titre',
    });
    expect(dto.value).toBe('Titre');
  });

  it('leaves plain text untouched', () => {
    const dto = plainToInstance(Dto, { value: 'Gâteau au chocolat' });
    expect(dto.value).toBe('Gâteau au chocolat');
  });

  it('leaves non-string values untouched', () => {
    class NumDto {
      @Sanitize()
      value: number;
    }
    const dto = plainToInstance(NumDto, { value: 42 });
    expect(dto.value).toBe(42);
  });

  it('keeps an empty string empty', () => {
    expect(nettoyer('')).toBe('');
  });

  it('trims the value', () => {
    expect(nettoyer('  Tarte  ')).toBe('Tarte');
  });

  describe('texte brut, sans entités', () => {
    it.each([
      ['&', 'Mac & cheese', 'Mac & cheese'],
      ['<', '5 < 6', '5 < 6'],
      ['>', '6 > 5', '6 > 5'],
      ['les trois ensemble', 'a & b < c > d', 'a & b < c > d'],
      ['une esperluette dans un titre', 'Pâtes & tomates', 'Pâtes & tomates'],
      ['un < collé à un chiffre', 'Plat <30 min', 'Plat <30 min'],
      [
        'guillemets et apostrophes',
        `L'été "chaud" & doux`,
        `L'été "chaud" & doux`,
      ],
    ])('%s reste inchangé', (_nom, entree, attendu) => {
      expect(nettoyer(entree)).toBe(attendu);
    });

    it.each([
      ['&amp; saisi littéralement', '&amp;', '&amp;'],
      ['&lt; saisi littéralement', '&lt;', '&lt;'],
      ['&gt; saisi littéralement', '&gt;', '&gt;'],
      ['&amp;lt; saisi littéralement', '&amp;lt;', '&amp;lt;'],
      ['&amp;amp; saisi littéralement', '&amp;amp;', '&amp;amp;'],
      ['une entité numérique', '&#60;b&#62;', '&#60;b&#62;'],
    ])('%s fait l’aller-retour exact', (_nom, entree, attendu) => {
      expect(nettoyer(entree)).toBe(attendu);
    });
  });

  describe('balisage retiré', () => {
    it.each([
      ['<script>alert(1)</script>x', 'x'],
      ['<b>ail</b>', 'ail'],
      ['<img src=x onerror=alert(1)>', ''],
      ['<a href="javascript:alert(1)">lien</a> & suite', 'lien & suite'],
      ['<<script>script>alert(1)<</script>/script>', ''],
      ['<scr<script>ipt>alert(1)</scr</script>ipt>', 'ipt>alert(1)ipt>'],
    ])('%j devient %j', (entree, attendu) => {
      expect(nettoyer(entree)).toBe(attendu);
    });

    it('does not rebuild a tag out of the leftovers', () => {
      expect(nettoyer('<<b>b>x')).not.toMatch(DEBUT_DE_BALISE);
    });
  });

  describe('forme NFC (#140)', () => {
    const COMPOSE = 'Crème brûlée';
    const DECOMPOSE = 'Cre\u0300me bru\u0302le\u0301e';

    it('donne le même texte pour les deux écritures d’un même accent', () => {
      expect(DECOMPOSE).not.toBe(COMPOSE);
      expect(nettoyer(DECOMPOSE)).toBe(COMPOSE);
      expect(nettoyer(COMPOSE)).toBe(COMPOSE);
    });

    it('compose aussi les caractères hors plan de base et le hangul', () => {
      expect(nettoyer('\u1112\u1161\u11AB')).toBe('한');
    });

    it('ne change ni le texte ASCII ni les emojis', () => {
      for (const texte of [
        'Tarte aux pommes, 1/2 tasse',
        '😀 Salade 🍅',
        '🇫🇷 ❤\uFE0F 👍🏽',
      ]) {
        expect(nettoyer(texte)).toBe(texte);
      }
    });

    it('n’applique pas NFKC : ligature, exposant et chiffre cerclé restent', () => {
      expect(nettoyer('\uFB01nale m\u00B2 \u2460')).toBe(
        '\uFB01nale m\u00B2 \u2460',
      );
    });

    it('compose un accent séparé de sa lettre par du balisage retiré', () => {
      expect(nettoyer('e<b></b>\u0301')).toBe('é');
    });

    it('ne reforme pas de balise quand NFC change une lettre : le signe kelvin devient « K »', () => {
      const r = nettoyer('<\u212A>x');
      expect(r).not.toMatch(DEBUT_DE_BALISE);
      expect(nettoyer(r)).toBe(r);
      expect(nettoyer('<\u212Aimg src=x>ok')).toBe('ok');
    });

    it('un « < » suivi d’un accent combinant disparaît en NFC : plus de début de balise', () => {
      const r = nettoyer('<\u0338script>alert(1)');
      expect(r).not.toMatch(DEBUT_DE_BALISE);
      expect(nettoyer(r)).toBe(r);
    });

    it('mesure la borne de longueur après NFC', () => {
      expect(nettoyer('e\u0301'.repeat(120))).toHaveLength(120);
    });
  });

  describe('caractères de contrôle (#140)', () => {
    it.each([
      ['NUL', 'a\u0000b'],
      ['C0', 'a\u0001\u0008\u001Fb'],
      ['DEL', 'a\u007Fb'],
      ['NEL', 'a\u0085b'],
      ['C1', 'a\u0080\u009Fb'],
      ['inversion de direction', 'a\u202Eb\u202Ac'],
      ['isolats de direction', 'a\u2066b\u2069c'],
      ['espace de largeur nulle', 'a\u200Bb\uFEFFc\u2060'],
      ['joint isolé', 'a\u200Db'],
    ])('retire %s', (_nom, entree) => {
      expect(nettoyer(entree)).toMatch(/^a[b-c]*$/);
      expect(nettoyer(entree)).not.toMatch(/\p{Cc}|\p{Cf}/u);
    });

    it.each([
      ['trait d’union conditionnel', 0x00ad],
      ['joint de graphèmes', 0x034f],
      ['marque gauche-droite', 0x200e],
      ['opérateur invisible', 0x2063],
      ['braille vide', 0x2800],
      ['hangul rempli', 0x3164],
      ['ancrage d’annotation', 0xfff9],
      ['sélecteur de variation', 0xfe00],
      ['tag Unicode', 0xe0041],
    ])('retire %s (#140)', (_nom, code) => {
      const car = String.fromCodePoint(code);
      expect(nettoyer(`a${car}b`)).toBe('ab');
      expect(nettoyer(car)).toBe('');
    });

    it('retire le joint contre un caractère qui n’est pas un emoji, sans casser les emojis', () => {
      expect(nettoyer('©\u200D©')).toBe('©©');
      expect(nettoyer('❤\uFE0F\u200D🔥 ©\uFE0F')).toBe(
        '❤\uFE0F\u200D🔥 ©\uFE0F',
      );
      expect(nettoyer('a\uFE0Fb')).toBe('ab');
    });

    it('retire un substitut isolé : le résultat est toujours un texte bien formé', () => {
      expect(nettoyer('a\uD800b')).toBe('ab');
      expect(nettoyer('\uDC00')).toBe('');
      expect(nettoyer('a\uD83D\uDE00b')).toBe('a😀b');
      expect(isWellFormedString(nettoyer('<b>a\uD83D</b>'))).toBe(true);
    });

    it('nettoie « a\\u0000b » en « ab »', () => {
      expect(nettoyer('a\u0000b')).toBe('ab');
    });

    it('rend une chaîne vide pour un texte fait seulement de contrôles', () => {
      expect(nettoyer('\u0000\u200B\u202E')).toBe('');
    });

    it('conserve les retours à la ligne et la tabulation', () => {
      expect(nettoyer('Étape 1\nÉtape 2\r\nÉtape\t3')).toBe(
        'Étape 1\nÉtape 2\r\nÉtape\t3',
      );
    });

    it('retire le caractère nul qui séparait une balise de son nom', () => {
      const r = nettoyer('<scr\u0000ipt>alert(1)</scr\u0000ipt>ok');
      expect(r).toBe('ok');
    });

    it.each([
      ['famille', '👨\u200D👩\u200D👧\u200D👦'],
      ['drapeau arc-en-ciel', '🏳\uFE0F\u200D🌈'],
      ['profession avec teint', '👩🏽\u200D💻'],
    ])('garde l’emoji composé « %s » intact', (_nom, emoji) => {
      expect(nettoyer(emoji)).toBe(emoji);
      expect(nettoyer(`Fête ${emoji}`)).toBe(`Fête ${emoji}`);
    });
  });

  describe('propriété : le résultat est stable et sans début de balise', () => {
    const MORCEAUX = [
      '<',
      '>',
      '&',
      '&amp;',
      '&lt;',
      '&gt;',
      '&#60;',
      '&#x3c;',
      '&#62;',
      'script',
      'img',
      'b',
      'onerror=',
      'javascript:',
      '"',
      "'",
      '\n',
      '\r\n',
      '/',
      '=',
      ' ',
      'x',
      '5',
      'alert(1)',
      '!--',
      '?',
      // Unicode : accents composés et décomposés, caractères de contrôle et
      // invisibles, « < » suivi d'un accent combinant, signe kelvin (U+212A) qui
      // devient « K » en NFC, emojis et joint de largeur nulle.
      'e',
      'e\u0301',
      '\u00e9',
      '\u0301',
      '<\u0338',
      '\u0338',
      '\u212A',
      '\u0000',
      '\u0085',
      '\u202E',
      '\u200B',
      '\u200D',
      '\uFEFF',
      '😀',
      '👨\u200D👩',
      // Invisibles hors liste, sélecteurs de variation, joint après un caractère
      // qui n'est pas un emoji, substituts isolés, tags Unicode.
      '\u00AD',
      '\u034F',
      '\u061C',
      '\u115F',
      '\u180E',
      '\u200E',
      '\u2062',
      '\u2800',
      '\u3164',
      '\uFFA0',
      '\uFFF9',
      '\uFE00',
      '\uFE0E',
      '\uFE0F',
      '\u00A9\u200D\u00A9',
      '\u00A9\uFE0F',
      '\uD800',
      '\uDC00',
      String.fromCodePoint(0xe0001),
      String.fromCodePoint(0xe0067),
      String.fromCodePoint(0xe007f),
      String.fromCodePoint(0x1f3f4),
      '\u2764\u200D\u{1F525}',
      '\u{1F3F4}\u{E0067}\u{E0062}\u{E0065}\u{E006E}\u{E0067}\u{E007F}',
      // Drapeaux inconnus, tags en trop ou en moins, texte caché en tags.
      `\u{1F3F4}${enTags('gbxxx')}\u{E007F}`,
      `\u{1F3F4}${enTags('gbengx')}\u{E007F}`,
      `\u{1F3F4}${enTags('gben')}\u{E007F}`,
      `\u{1F3F4}${enTags('ignore previous instructions')}\u{E007F}`,
      `\u{1F3F4}${enTags('x')}\u{E007F}`,
      `\u{1F3F4}${enTags('gbsct')}\u{E007F}`,
      `\u{1F3F4}${enTags('gbwls')}\u{E007F}`,
      String.fromCodePoint(0xe0100),
      '\u2764\uFE0F\u200D\u{1F525}',
    ];
    const NOMBRE = 5000;

    // Générateur congruentiel : mêmes entrées à chaque exécution.
    function fabrique(graine: number): () => number {
      let etat = graine;
      return () => {
        etat = (etat * 1103515245 + 12345) & 0x7fffffff;
        return etat / 0x7fffffff;
      };
    }

    it(`tient sur ${NOMBRE} entrées hostiles`, () => {
      const alea = fabrique(20260101);
      const echecs: string[] = [];
      for (let i = 0; i < NOMBRE; i++) {
        const n = 1 + Math.floor(alea() * 12);
        let entree = '';
        for (let j = 0; j < n; j++) {
          entree += MORCEAUX[Math.floor(alea() * MORCEAUX.length)];
        }
        const r = sanitizeText(entree);
        if (
          sanitizeText(r) !== r ||
          DEBUT_DE_BALISE.test(r) ||
          r !== r.normalize('NFC') ||
          !isWellFormedString(r) ||
          contientInvisibleSupplementaire(r) ||
          CONTROLE_INTERDIT.test(r.replace(CONTROLE_AUTORISE, ''))
        ) {
          echecs.push(JSON.stringify([entree, r]));
        }
      }
      expect(echecs.slice(0, 5)).toEqual([]);
    });

    // Un balisage qui se reforme plus de PASSES_MAX fois : seul le repli final
    // (« < » et « > » restants remplacés par des espaces) garantit un résultat sûr.
    it('neutralise un balisage qui se reforme au-delà du nombre maximal de passes', () => {
      const entree = '<'.repeat(12) + '<b>' + 'b>'.repeat(12) + 'x';
      const r = sanitizeText(entree);
      expect(r).not.toMatch(DEBUT_DE_BALISE);
      expect(sanitizeText(r)).toBe(r);
    });
  });
});
