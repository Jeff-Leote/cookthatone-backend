import { plainToInstance } from 'class-transformer';
import { Sanitize, sanitizeText } from './sanitize.decorator';

class Dto {
  @Sanitize()
  value: string;
}

// Ce qu'un navigateur lit comme une balise ou un commentaire : « < » suivi
// d'une lettre, de « ! » ou de « ? », ou « </ » suivi d'une lettre.
const DEBUT_DE_BALISE = /<[A-Za-z!?]|<\/[A-Za-z]/;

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
        if (sanitizeText(r) !== r || DEBUT_DE_BALISE.test(r)) {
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
