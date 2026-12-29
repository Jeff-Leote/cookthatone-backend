import { sanitizeText } from '../../common/decorators/sanitize.decorator';
import { cleanText } from './text';

const enTags = (texte: string): string =>
  Array.from(texte)
    .map((lettre) => String.fromCodePoint(0xe0000 + lettre.charCodeAt(0)))
    .join('');

describe('cleanText', () => {
  it('retire le balisage et conserve le texte', () => {
    expect(cleanText('Mélanger <b>la farine</b> et <i>le sel</i>', 200)).toBe(
      'Mélanger la farine et le sel',
    );
  });

  it('retire un script avec son contenu, ainsi qu’une feuille de style', () => {
    expect(
      cleanText('avant<script>alert(1)</script><style>a{}</style>après', 200),
    ).toBe('avantaprès');
  });

  it('retire un gestionnaire d’événement et une image', () => {
    expect(cleanText('<img src=x onerror=alert(1)>ok', 200)).toBe('ok');
  });

  it('décode les entités sans réécrire le « & »', () => {
    expect(cleanText('Tom &amp; Jerry &eacute;t&eacute; l&#039;an', 200)).toBe(
      "Tom & Jerry été l'an",
    );
  });

  it('retire le balisage caché derrière des entités', () => {
    expect(cleanText('&lt;script&gt;alert(1)&lt;/script&gt;ok', 200)).toBe(
      'ok',
    );
    expect(cleanText('&lt;b&gt;gras&lt;/b&gt;', 200)).toBe('gras');
  });

  it('neutralise un chevron isolé : jamais de « < » ni de « > » dans la sortie', () => {
    expect(cleanText('moins de 5 < 6 minutes et 7 > 3', 200)).toBe(
      'moins de 5 6 minutes et 7 3',
    );
  });

  it('normalise les espaces et les sauts de ligne', () => {
    expect(cleanText('  a \n\t b   c  ', 200)).toBe('a b c');
  });

  it('conserve les lignes en mode multiligne et transforme les blocs en lignes', () => {
    expect(
      cleanText('<p>un</p><p>deux</p>trois<br>quatre\n\n\ncinq', 200, {
        multiline: true,
      }),
    ).toBe('un\ndeux\ntrois\nquatre\ncinq');
  });

  it('retire les caractères de contrôle, invisibles et de direction', () => {
    expect(cleanText('a\u0000b\u200Bc\u202Ed\uFEFFe', 200)).toBe('a b c d e');
  });

  it('borne la longueur sans couper une paire de substituts', () => {
    expect(cleanText('abcdef', 3)).toBe('abc');
    const cut = cleanText('ab😀cd', 3);
    expect(cut).toBe('ab');
  });

  it.each([[undefined], [null], [12], [{}], [['a']], [true]])(
    'renvoie une chaîne vide pour %j (mauvais type)',
    (value) => {
      expect(cleanText(value, 100)).toBe('');
    },
  );

  // Avant le plafonnement des entrées, ce cas (limite haute, balise jamais
  // fermée) demandait plus de 80 s : le motif relisait tout le reste du texte.
  it('traite sans lenteur une balise « <br » jamais fermée avec une limite haute', () => {
    const start = Date.now();
    cleanText('<br '.repeat(250000), 202000);
    expect(Date.now() - start).toBeLessThan(1000);
  });

  describe('valeur encodée plusieurs fois (M1)', () => {
    const payloads = [
      '<img src=x onerror=alert(1)>',
      '<script>alert(1)</script>ok',
      '<a href=javascript:alert(1)>lien</a>',
    ];
    const encode = (text: string, levels: number) => {
      let result = text;
      for (let i = 0; i < levels; i++) {
        result = result
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
      }
      return result;
    };

    it.each([0, 1, 2, 3, 4, 5, 6, 8, 12])(
      'ne laisse ni « < » ni « > » quand la valeur est encodée %i fois',
      (levels) => {
        for (const payload of payloads) {
          const output = cleanText(encode(payload, levels), 500);
          expect(output).not.toMatch(/[<>]/);
        }
      },
    );

    it('retire entièrement la balise quand l’encodage reste dans la borne des passes', () => {
      expect(cleanText(encode('<script>alert(1)</script>ok', 3), 500)).toBe(
        'ok',
      );
      expect(cleanText(encode('<b>gras</b>', 5), 500)).toBe('gras');
    });

    it('garde une esperluette légitime', () => {
      expect(cleanText('Tom &amp; Jerry', 200)).toBe('Tom & Jerry');
    });
  });

  describe('plafond de balises', () => {
    it('traite comme du texte brut un texte de plus de 100 « < », sans « < » ni « > » en sortie', () => {
      const output = cleanText(
        `${'<b>'.repeat(300)}texte<script>alert(1)</script>`,
        2000,
      );
      expect(output).not.toMatch(/[<>]/);
      expect(output).toContain('texte');
    });

    it('lit encore normalement un texte à 100 balises ouvrantes ou moins', () => {
      expect(
        cleanText(`${'<b>'.repeat(50)}gras${'</b>'.repeat(50)}`, 200),
      ).toBe('gras');
    });

    it('retire le balisage borné d’un texte brut sans fermeture interminable', () => {
      expect(cleanText('<br '.repeat(5000), 50)).not.toMatch(/[<>]/);
    });
  });

  describe('forme NFC et compatibilité avec @Sanitize() (#140)', () => {
    it('donne le même texte pour les deux écritures d’un accent', () => {
      expect(cleanText('Cre\u0300me bru\u0302le\u0301e', 200)).toBe(
        'Cr\u00e8me br\u00fbl\u00e9e',
      );
      expect(cleanText('Cr\u00e8me', 200)).toBe('Cr\u00e8me');
    });

    it('n’applique pas NFKC : ligature et exposant restent', () => {
      expect(cleanText('\uFB01nale m\u00B2', 200)).toBe('\uFB01nale m\u00B2');
    });

    it('compose un accent séparé de sa lettre par du balisage retiré', () => {
      expect(cleanText('e<b></b>\u0301', 200)).toBe('\u00e9');
    });

    it('mesure la borne après NFC : des paires lettre + accent comptent pour un caractère', () => {
      expect(cleanText('e\u0301'.repeat(10), 5)).toBe('\u00e9'.repeat(5));
    });

    it('remplace toujours un caractère de contrôle par une espace', () => {
      expect(cleanText('a\u0000b\u0085c', 200)).toBe('a b c');
    });

    // Même propriété que celle vérifiée sur 30 000 entrées à l'audit du #130 :
    // un texte déjà rendu par cleanText traverse @Sanitize() sans changer, donc
    // le brouillon de l'aperçu est enregistré tel quel à la confirmation.
    describe('sanitizeText(cleanText(x)) === cleanText(x)', () => {
      const MORCEAUX = [
        '<',
        '>',
        '&',
        '&amp;',
        '&lt;',
        '&gt;',
        '&#60;',
        '&quot;',
        '&nbsp;',
        '<b>',
        '</b>',
        '<br>',
        '</p>',
        '<script>',
        '</script>',
        '<img src=x>',
        'script',
        'img',
        'x',
        '5',
        ' ',
        '\n',
        '\r\n',
        '\t',
        '"',
        "'",
        '/',
        '=',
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
        '\u00A0',
        '\u2000',
        '\u2028',
        '😀',
        '👨\u200D👩',
        '\u1112\u1161\u11ab',
        '\u0344',
        '\u00AD',
        '\u034F',
        '\u061C',
        '\u2063',
        '\u2800',
        '\u3164',
        '\uFFFA',
        '\uFE0E',
        '\uFE0F',
        '\u00A9\u200D\u00A9',
        '\uD800',
        '\uDC00',
        String.fromCodePoint(0xe0001),
        String.fromCodePoint(0xe0100),
        String.fromCodePoint(0xe0067),
        String.fromCodePoint(0xe007f),
        String.fromCodePoint(0x1f3f4),
        '\u2764\u200D\u{1F525}',
        `\u{1F3F4}${enTags('gbeng')}\u{E007F}`,
        `\u{1F3F4}${enTags('gbsct')}\u{E007F}`,
        `\u{1F3F4}${enTags('gbwls')}\u{E007F}`,
        `\u{1F3F4}${enTags('gbxxx')}\u{E007F}`,
        `\u{1F3F4}${enTags('x')}\u{E007F}`,
      ];
      const NOMBRE = 5000;

      function fabrique(graine: number): () => number {
        let etat = graine;
        return () => {
          etat = (etat * 1103515245 + 12345) & 0x7fffffff;
          return etat / 0x7fffffff;
        };
      }

      it.each([[false], [true]])(
        'tient sur 5000 entrées hostiles (multiligne : %s)',
        (multiline) => {
          const alea = fabrique(multiline ? 20261227 : 20261228);
          const echecs: string[] = [];
          for (let i = 0; i < NOMBRE; i++) {
            const n = 1 + Math.floor(alea() * 14);
            let entree = '';
            for (let j = 0; j < n; j++) {
              entree += MORCEAUX[Math.floor(alea() * MORCEAUX.length)];
            }
            const nettoye = cleanText(entree, 60, { multiline });
            if (sanitizeText(nettoye) !== nettoye) {
              echecs.push(JSON.stringify([entree, nettoye]));
            }
          }
          expect(echecs.slice(0, 5)).toEqual([]);
        },
      );

      // La coupe à la longueur maximale peut tomber dans la suite de tags d'un
      // drapeau ou entre un emoji et son joint : le résultat reste stable.
      it.each([[false], [true]])(
        'reste stable quand la coupe tombe dans un drapeau, longueurs de 1 à 20 (multiligne : %s)',
        (multiline) => {
          const drapeaux = [
            `\u{1F3F4}${enTags('gbeng')}\u{E007F}`,
            `\u{1F3F4}${enTags('gbsct')}\u{E007F}`,
            `\u{1F3F4}${enTags('gbwls')}\u{E007F}`,
          ];
          const morceaux = [
            ...drapeaux,
            `\u{1F3F4}${enTags('gbxxx')}\u{E007F}`,
            '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}',
            '\u2764\uFE0F\u200D\u{1F525}',
            'a',
            ' ',
            'tarte',
          ];
          const alea = fabrique(multiline ? 20270101 : 20270102);
          const echecs: string[] = [];
          for (let i = 0; i < NOMBRE; i++) {
            const n = 1 + Math.floor(alea() * 6);
            let entree = '';
            for (let j = 0; j < n; j++) {
              entree += morceaux[Math.floor(alea() * morceaux.length)];
            }
            const maximum = 1 + Math.floor(alea() * 20);
            const nettoye = cleanText(entree, maximum, { multiline });
            if (sanitizeText(nettoye) !== nettoye) {
              echecs.push(JSON.stringify([entree, maximum, nettoye]));
            }
          }
          expect(echecs.slice(0, 5)).toEqual([]);
        },
      );

      it('une coupe dans les tags d’un drapeau ne laisse aucun tag orphelin', () => {
        const drapeau = `\u{1F3F4}${enTags('gbeng')}\u{E007F}`;
        // « ab » + drapeau : la coupe tombe après 3 tags (3 + 2 x 3 unités).
        const nettoye = cleanText(`ab${drapeau}`, 2 + 2 + 6);
        expect(nettoye).toBe('ab\u{1F3F4}');
        expect(sanitizeText(nettoye)).toBe(nettoye);
      });
    });
  });
});
