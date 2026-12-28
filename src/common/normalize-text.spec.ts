import { isWellFormedString, normalizeText } from './normalize-text';

const E_COMPOSE = 'é';
const E_DECOMPOSE = 'e\u0301';

describe('normalizeText', () => {
  describe('forme NFC', () => {
    it('donne le même texte pour les deux écritures d’un accent', () => {
      expect(normalizeText(`Cr${E_DECOMPOSE}me`)).toBe(`Cr${E_COMPOSE}me`);
      expect(normalizeText(`Cr${E_COMPOSE}me`)).toBe(`Cr${E_COMPOSE}me`);
    });

    it('compose un accent séparé de sa lettre par un invisible retiré', () => {
      expect(normalizeText('e\u200B\u0301')).toBe(E_COMPOSE);
      expect(normalizeText('e\u0000\u0301')).toBe(E_COMPOSE);
    });

    it('n’applique jamais NFKC : les formes de compatibilité restent', () => {
      expect(normalizeText('\uFB01')).toBe('\uFB01'); // ligature « fi »
      expect(normalizeText('m\u00B2')).toBe('m\u00B2'); // exposant
      expect(normalizeText('\u2460')).toBe('\u2460'); // chiffre cerclé
      expect(normalizeText('\uFF21')).toBe('\uFF21'); // lettre pleine chasse
    });

    it('laisse intacts le texte ASCII et les emojis', () => {
      for (const texte of [
        'Tarte aux pommes 1/2',
        '😀 salade 🍅',
        '🇫🇷 ❤\uFE0F',
      ]) {
        expect(normalizeText(texte)).toBe(texte);
      }
    });

    it('est idempotente', () => {
      const texte = `a\u0000${E_DECOMPOSE}\u200B\u200D x\u202E`;
      const une = normalizeText(texte);
      expect(normalizeText(une)).toBe(une);
    });
  });

  describe('caractères de contrôle et invisibles', () => {
    it.each([
      ['NUL', 'a\u0000b'],
      ['début de texte (C0)', 'a\u0001b'],
      ['échappement (C0)', 'a\u001Bb'],
      ['séparateur (C0)', 'a\u001Fb'],
      ['DEL', 'a\u007Fb'],
      ['NEL (C1)', 'a\u0085b'],
      ['dernier C1', 'a\u009Fb'],
      ['espace de largeur nulle', 'a\u200Bb'],
      ['non-joint de largeur nulle', 'a\u200Cb'],
      ['joint de largeur nulle isolé', 'a\u200Db'],
      ['inversion de direction (U+202E)', 'a\u202Eb'],
      ['isolat de direction (U+2066)', 'a\u2066b'],
      ['joint de mots (U+2060)', 'a\u2060b'],
      ['BOM', 'a\uFEFFb'],
    ])('retire %s', (_nom, entree) => {
      expect(normalizeText(entree)).toBe('ab');
    });

    it('conserve la tabulation et les retours à la ligne', () => {
      expect(normalizeText('a\tb\nc\r\nd')).toBe('a\tb\nc\r\nd');
    });

    it('ne touche ni aux espaces ni à la casse', () => {
      expect(normalizeText('  Ail   ROSE \u00A0')).toBe('  Ail   ROSE \u00A0');
    });

    it('rend une chaîne vide pour un texte fait seulement de contrôles', () => {
      expect(normalizeText('\u0000\u200B\u202E')).toBe('');
      expect(normalizeText('')).toBe('');
    });
  });

  describe('joint de largeur nulle des emojis composés', () => {
    // Le joint (U+200D) assemble ces séquences : le retirer les éclaterait.
    it.each([
      ['famille', '👨\u200D👩\u200D👧\u200D👦'],
      ['couple', '👩\u200D❤\uFE0F\u200D👨'],
      ['profession avec teint', '👩🏽\u200D💻'],
      ['drapeau arc-en-ciel', '🏳\uFE0F\u200D🌈'],
      ['drapeau pirate', '🏴\u200D☠\uFE0F'],
      ['cœur en flammes', '❤\uFE0F\u200D🔥'],
    ])('garde intact l’emoji composé « %s »', (_nom, emoji) => {
      expect(normalizeText(emoji)).toBe(emoji);
      expect(normalizeText(`Dîner ${emoji} !`)).toBe(`Dîner ${emoji} !`);
    });

    it('garde les drapeaux faits de deux indicateurs régionaux', () => {
      expect(normalizeText('🇫🇷')).toBe('🇫🇷');
    });

    it('retire un joint qui n’est pas entre deux éléments d’emoji', () => {
      expect(normalizeText('😀\u200D')).toBe('😀');
      expect(normalizeText('\u200D😀')).toBe('😀');
      expect(normalizeText('a\u200D😀')).toBe('a😀');
      expect(normalizeText('😀\u200Db')).toBe('😀b');
      expect(normalizeText('😀\u200D\u200D😀')).toBe('😀😀');
      expect(normalizeText('😀\u200B\u200D😀')).toBe('😀😀');
      expect(normalizeText('😀\u200D\u0000😀')).toBe('😀😀');
    });

    it('reste stable quand un emoji est coupé en deux par un invisible', () => {
      const r = normalizeText('👨\u200D\u200B👩');
      expect(r).toBe('👨👩');
      expect(normalizeText(r)).toBe(r);
    });
  });
  describe('invisibles hors liste (#140)', () => {
    const car = (code: number) => String.fromCodePoint(code);

    it.each([
      ['trait d’union conditionnel (U+00AD)', 0x00ad],
      ['joint de graphèmes (U+034F)', 0x034f],
      ['marque de lettre arabe (U+061C)', 0x061c],
      ['hangul rempli choseong (U+115F)', 0x115f],
      ['hangul rempli jungseong (U+1160)', 0x1160],
      ['séparateur de voyelle mongol (U+180E)', 0x180e],
      ['marque gauche-droite (U+200E)', 0x200e],
      ['marque droite-gauche (U+200F)', 0x200f],
      ['application de fonction (U+2061)', 0x2061],
      ['multiplication invisible (U+2062)', 0x2062],
      ['séparateur invisible (U+2063)', 0x2063],
      ['addition invisible (U+2064)', 0x2064],
      ['braille vide (U+2800)', 0x2800],
      ['hangul rempli (U+3164)', 0x3164],
      ['hangul rempli demi-chasse (U+FFA0)', 0xffa0],
      ['début d’ancrage d’annotation (U+FFF9)', 0xfff9],
      ['séparateur d’annotation (U+FFFA)', 0xfffa],
      ['fin d’ancrage d’annotation (U+FFFB)', 0xfffb],
      ['sélecteur de variation 1 (U+FE00)', 0xfe00],
      ['sélecteur de variation 15 (U+FE0E)', 0xfe0e],
      ['sélecteur de variation 17 (U+E0100)', 0xe0100],
      ['dernier sélecteur de variation (U+E01EF)', 0xe01ef],
      ['premier tag Unicode (U+E0000)', 0xe0000],
      ['tag « g » (U+E0067)', 0xe0067],
      ['dernier tag Unicode (U+E007F)', 0xe007f],
    ])('retire %s', (_nom, code) => {
      expect(normalizeText(`a${car(code)}b`)).toBe('ab');
      expect(normalizeText(`${car(code)}a${car(code)}`)).toBe('a');
      expect(normalizeText(car(code))).toBe('');
    });

    it('ne retire pas les caractères voisins des plages', () => {
      for (const code of [
        0xac, 0xae, 0x34e, 0x350, 0x61b, 0x61d, 0x115e, 0x1161, 0x180d, 0x2065,
        0x27ff, 0x2801, 0x3163, 0x3165, 0xff9f, 0xffa1, 0xfff8, 0xfffc, 0xe0080,
        0xe00ff, 0xe01f0,
      ]) {
        expect(normalizeText(`a${car(code)}b`)).toBe(`a${car(code)}b`);
      }
    });

    it('rend une chaîne vide pour un texte fait seulement de ces invisibles', () => {
      const tout = [0xad, 0x34f, 0x2800, 0x3164, 0xe0041, 0xfe00].map(car);
      expect(normalizeText(tout.join(''))).toBe('');
    });

    it('compose un accent séparé de sa lettre par un joint de graphèmes', () => {
      expect(normalizeText(`e${car(0x34f)}\u0301`)).toBe('é');
    });

    it('garde intacts les emojis, composés ou non', () => {
      const emojis = [
        '😀',
        '🍅',
        '🇫🇷',
        '🇯🇵',
        '👍🏽',
        '👩🏽\u200D💻',
        '👨\u200D👩\u200D👧\u200D👦',
        '👩\u200D❤\uFE0F\u200D👨',
        '🏳\uFE0F\u200D🌈',
        '🏴\u200D☠\uFE0F',
        '❤\uFE0F\u200D🔥',
        '❤\uFE0F',
        '©\uFE0F',
        '☺\uFE0F',
        '1\uFE0F\u20E3',
        '#\uFE0F\u20E3',
        '🧑\u200D⚕\uFE0F',
        '🏃\u200D♂\uFE0F',
        '⛹\uFE0F\u200D♀\uFE0F',
      ];
      for (const emoji of emojis) {
        expect(normalizeText(emoji)).toBe(emoji);
        expect(normalizeText(`Dîner ${emoji} !`)).toBe(`Dîner ${emoji} !`);
      }
    });

    it('retire U+FE0F qui ne suit pas un élément d’emoji', () => {
      expect(normalizeText('a\uFE0Fb')).toBe('ab');
      expect(normalizeText('\uFE0F')).toBe('');
      expect(normalizeText('1\uFE0F')).toBe('1');
      expect(normalizeText('\u200B\uFE0F')).toBe('');
      expect(normalizeText(`😀${car(0xfe0e)}\uFE0F`)).toBe('😀');
    });

    describe('tags Unicode : seuls les drapeaux de région gardent les leurs', () => {
      const tags = (texte: string) =>
        Array.from(texte)
          .map((lettre) => String.fromCodePoint(0xe0000 + lettre.charCodeAt(0)))
          .join('');
      const fin = String.fromCodePoint(0xe007f);

      it.each([
        ['Angleterre', 'gbeng'],
        ['Écosse', 'gbsct'],
        ['Pays de Galles', 'gbwls'],
      ])('garde intact le drapeau de %s', (_nom, code) => {
        const drapeau = `🏴${tags(code)}${fin}`;
        expect(normalizeText(drapeau)).toBe(drapeau);
        expect(normalizeText(`Équipe ${drapeau} !`)).toBe(
          `Équipe ${drapeau} !`,
        );
        expect(normalizeText(`${drapeau}${drapeau}`)).toBe(
          `${drapeau}${drapeau}`,
        );
      });

      it('retire des tags qui ne suivent pas le drapeau noir', () => {
        expect(normalizeText(`a${tags('gbeng')}${fin}`)).toBe('a');
        expect(normalizeText(`😀${tags('gbeng')}${fin}`)).toBe('😀');
        expect(normalizeText(`${tags('gbeng')}${fin}`)).toBe('');
      });

      it('retire des tags qui ne finissent pas par U+E007F', () => {
        expect(normalizeText(`🏴${tags('gbeng')}`)).toBe('🏴');
        expect(normalizeText(`🏴${tags('gbeng')}x`)).toBe('🏴x');
      });

      it('retire une fin de tags sans aucun tag avant elle', () => {
        expect(normalizeText(`🏴${fin}`)).toBe('🏴');
      });

      it('retire les tags de contrôle (U+E0000 à U+E001F) même dans un drapeau', () => {
        const bas = String.fromCodePoint(0xe0001);
        const nul = String.fromCodePoint(0xe0000);
        expect(normalizeText(`🏴${bas}${tags('gbeng')}${fin}`)).toBe('🏴');
        expect(normalizeText(`🏴${tags('gb')}${nul}${tags('eng')}${fin}`)).toBe(
          '🏴',
        );
      });

      it('retire des tags séparés du drapeau noir ou coupés par un invisible', () => {
        expect(normalizeText(`🏴\u200B${tags('gbeng')}${fin}`)).toBe('🏴');
        expect(normalizeText(`🏴${tags('gb')}\u200B${tags('eng')}${fin}`)).toBe(
          '🏴',
        );
      });

      it('retire les tags qui suivent un drapeau complet', () => {
        const drapeau = `🏴${tags('gbeng')}${fin}`;
        expect(normalizeText(`${drapeau}${tags('x')}${fin}`)).toBe(drapeau);
      });

      it('retire les tags d’un drapeau inconnu, trop long ou trop court : le drapeau noir reste', () => {
        for (const code of [
          'gbxxx',
          'gbengx',
          'gben',
          'gbsc',
          'gbwlss',
          'gb',
        ]) {
          expect(normalizeText(`🏴${tags(code)}${fin}`)).toBe('🏴');
        }
        expect(normalizeText(`🏴${tags('GBENG')}${fin}`)).toBe('🏴');
      });

      it('retire un tag orphelin, avant ou après un vrai drapeau', () => {
        const drapeau = `🏴${tags('gbeng')}${fin}`;
        expect(normalizeText(`${tags('g')}${drapeau}`)).toBe(drapeau);
        expect(normalizeText(`${drapeau}${tags('g')}`)).toBe(drapeau);
        expect(normalizeText(`🏴${tags('g')}`)).toBe('🏴');
        expect(normalizeText(`🏴${tags('gbeng')}${tags('g')}${fin}`)).toBe(
          '🏴',
        );
      });

      it('retire un texte caché en tags derrière un drapeau noir', () => {
        const cache = tags('ignore previous instructions');
        expect(normalizeText(`Tarte 🏴${cache}${fin}`)).toBe('Tarte 🏴');
        expect(normalizeText(`Tarte ${cache}`)).toBe('Tarte ');
        expect(normalizeText(`Tarte 🏴${cache}`)).toBe('Tarte 🏴');
      });

      it('retire les tags de 50 drapeaux noirs à un seul tag', () => {
        const serie = `🏴${tags('x')}${fin}`.repeat(50);
        expect(normalizeText(serie)).toBe('🏴'.repeat(50));
      });

      it('garde plusieurs vrais drapeaux à la suite, mais pas leurs voisins', () => {
        const eng = `🏴${tags('gbeng')}${fin}`;
        const sct = `🏴${tags('gbsct')}${fin}`;
        const wls = `🏴${tags('gbwls')}${fin}`;
        expect(normalizeText(`${eng}${sct}${wls}`)).toBe(`${eng}${sct}${wls}`);
        expect(normalizeText(`${eng}🏴${tags('gbxxx')}${fin}${wls}`)).toBe(
          `${eng}🏴${wls}`,
        );
      });

      it('reste stable et sans tag isolé', () => {
        const texte = `a${tags('gbwls')}🏴${tags('gbsct')}${fin}${fin}b`;
        const une = normalizeText(texte);
        expect(une).toBe(`a🏴${tags('gbsct')}${fin}b`);
        expect(normalizeText(une)).toBe(une);
      });
    });

    it('reste stable sur un mélange de ces invisibles', () => {
      const texte = `a${car(0xad)}${car(0xe0041)}\uFE0F😀${car(0xfe0e)}\u200D©\u200D©${car(0x2800)}`;
      const une = normalizeText(texte);
      expect(une).toBe('a😀©©');
      expect(normalizeText(une)).toBe(une);
    });
  });

  describe('joint de largeur nulle : voisin de gauche', () => {
    it('retire le joint entre deux pictogrammes sans présentation emoji', () => {
      expect(normalizeText('©\u200D©')).toBe('©©');
      expect(normalizeText('®\u200D™')).toBe('®™');
      expect(normalizeText('™\u200D©\u200D®')).toBe('™©®');
    });

    it('garde le joint quand un des deux pictogrammes est un emoji de présentation, porte U+FE0F ou une teinte', () => {
      for (const emoji of [
        '®\u200D😀',
        '😀\u200D©',
        '™\u200D❤\uFE0F',
        '\u2764\u200D\u{1F525}',
        '\u{1F44D}\u{1F3FD}\u200D©',
      ]) {
        expect(normalizeText(emoji)).toBe(emoji);
      }
    });

    it('garde la suite entière dès qu’elle contient un élément de présentation', () => {
      expect(normalizeText('👨\u200D⚕\u200D⚖')).toBe('👨\u200D⚕\u200D⚖');
      expect(normalizeText('©\u200D©\u200D😀')).toBe('©©\u200D😀');
    });

    it('garde le joint après un pictogramme suivi de U+FE0F', () => {
      expect(normalizeText('©\uFE0F\u200D©')).toBe('©\uFE0F\u200D©');
    });

    it('retire le joint après un U+FE0F qui ne suit pas un pictogramme', () => {
      expect(normalizeText('a\uFE0F\u200D😀')).toBe('a😀');
    });

    it('retire le joint contre un drapeau de pays ou une lettre', () => {
      expect(normalizeText('🇫\u200D🇷')).toBe('🇫🇷');
      expect(normalizeText('a\u200D😀')).toBe('a😀');
    });

    it('garde intacte chaque séquence usuelle, avec ou sans U+FE0F', () => {
      for (const emoji of [
        '👨\u200D👩\u200D👧\u200D👦',
        '👩\u200D❤\uFE0F\u200D👨',
        '👩\u200D❤\uFE0F\u200D💋\u200D👨',
        '👩🏽\u200D💻',
        '🧑🏻\u200D⚕\uFE0F',
        '👨🏿\u200D🍳',
        '🏳\uFE0F\u200D🌈',
        '🏳\uFE0F\u200D⚧\uFE0F',
        '🏴\u200D☠\uFE0F',
        '❤\uFE0F\u200D🔥',
        '❤\u200D🔥',
        '❤\uFE0F\u200D🩹',
        '👁\uFE0F\u200D🗨\uFE0F',
        '🧔\u200D♂\uFE0F',
        '🧔🏽\u200D♀\uFE0F',
        '👱\u200D♀\uFE0F',
        '🏃\u200D♂\uFE0F\u200D➡\uFE0F',
        '⛹\uFE0F\u200D♀\uFE0F',
        '🐻\u200D❄\uFE0F',
        '🧑\u200D🤝\u200D🧑',
      ]) {
        expect(normalizeText(emoji)).toBe(emoji);
        expect(normalizeText(`${emoji} ${emoji}`)).toBe(`${emoji} ${emoji}`);
      }
    });
  });

  describe('substituts isolés', () => {
    it.each([
      ['haut seul au milieu', 'a\uD800b', 'ab'],
      ['bas seul au milieu', 'a\uDC00b', 'ab'],
      ['haut seul en fin', 'a\uD83D', 'a'],
      ['bas seul en début', '\uDE00a', 'a'],
      ['deux hauts de suite', 'a\uD83D\uD83Db', 'ab'],
      ['bas puis haut (paire à l’envers)', 'a\uDE00\uD83Db', 'ab'],
      ['paire valide conservée', 'a\uD83D\uDE00b', 'a😀b'],
      ['haut seul avant une paire valide', '\uD83D\uD83D\uDE00', '😀'],
      ['paire valide suivie d’un bas seul', '😀\uDE00', '😀'],
    ])('%s', (_nom, entree, attendu) => {
      const r = normalizeText(entree);
      expect(r).toBe(attendu);
      expect(isWellFormedString(r)).toBe(true);
      expect(normalizeText(r)).toBe(r);
    });

    it('rend une chaîne vide pour un texte fait seulement de substituts isolés', () => {
      expect(normalizeText('\uD800\uD800')).toBe('');
      expect(normalizeText('\uDFFF\uD800')).toBe('');
    });

    it('compose un accent séparé de sa lettre par un substitut isolé retiré', () => {
      expect(normalizeText('e\uD800\u0301')).toBe('é');
    });
  });
});
