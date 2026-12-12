import { cleanText } from './text';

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
    expect(cleanText('a\u0000b​c‮d﻿e', 200)).toBe('a b c d e');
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
});
