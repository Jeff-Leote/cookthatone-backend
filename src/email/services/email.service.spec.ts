import { isInvisibleOrControl } from '../../common/invisible-chars';
import {
  EmailService,
  formatSubjectTitle,
  MAX_SUBJECT_TITLE_LENGTH,
} from './email.service';

describe('formatSubjectTitle (#133)', () => {
  it('laisse un titre ordinaire inchangé', () => {
    expect(formatSubjectTitle('Tarte aux pommes')).toBe('Tarte aux pommes');
  });

  it('remplace retours à la ligne, tabulations et espaces multiples par une espace', () => {
    expect(formatSubjectTitle('Tarte\r\naux\n\npommes\t  maison')).toBe(
      'Tarte aux pommes maison',
    );
  });

  it('retire les espaces de début et de fin', () => {
    expect(formatSubjectTitle('  \n Tarte \n ')).toBe('Tarte');
  });

  it('accepte un titre exactement à la limite sans le couper', () => {
    const title = 'a'.repeat(MAX_SUBJECT_TITLE_LENGTH);
    expect(formatSubjectTitle(title)).toBe(title);
  });

  it('coupe un titre plus long que la limite et le termine par « … »', () => {
    const out = formatSubjectTitle('a'.repeat(MAX_SUBJECT_TITLE_LENGTH + 1));
    expect(out).toHaveLength(MAX_SUBJECT_TITLE_LENGTH);
    expect(out.endsWith('…')).toBe(true);
  });

  it('ne laisse pas d’espace avant « … » quand la coupe tombe sur une espace', () => {
    const head = 'a'.repeat(MAX_SUBJECT_TITLE_LENGTH - 2);
    expect(formatSubjectTitle(`${head} bbbbbbbb`)).toBe(`${head}…`);
  });
});

describe('formatSubjectTitle : points de code et caractères invisibles (#133)', () => {
  // Les caractères spéciaux sont construits par leur point de code : le fichier
  // ne contient aucun caractère invisible.
  const char = (code: number) => String.fromCodePoint(code);
  const EMOJI = char(0x1f600);
  const codePoints = (value: string) => Array.from(value).length;
  // Substitut haut sans bas, ou bas sans haut (parcours des unités UTF-16).
  const hasLoneSurrogate = (value: string): boolean => {
    for (let i = 0; i < value.length; i++) {
      const unit = value.charCodeAt(i);
      if (unit >= 0xd800 && unit <= 0xdbff) {
        const next = value.charCodeAt(i + 1);
        if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
        i++;
      } else if (unit >= 0xdc00 && unit <= 0xdfff) {
        return true;
      }
    }
    return false;
  };

  it('laisse un titre court contenant un emoji inchangé', () => {
    expect(formatSubjectTitle(`Gâteau ${EMOJI} au chocolat`)).toBe(
      `Gâteau ${EMOJI} au chocolat`,
    );
  });

  it('détecte bien un substitut isolé (garde-fou du test)', () => {
    expect(hasLoneSurrogate(`a${EMOJI.slice(0, 1)}b`)).toBe(true);
    expect(hasLoneSurrogate(`a${EMOJI.slice(1)}b`)).toBe(true);
    expect(hasLoneSurrogate(`a${EMOJI}b`)).toBe(false);
  });

  it('ne coupe pas un emoji placé exactement à la frontière de coupe', () => {
    // L'emoji occupe les unités UTF-16 98 et 99 : une coupe à 99 unités
    // laisserait un substitut orphelin.
    const head = 'a'.repeat(MAX_SUBJECT_TITLE_LENGTH - 2);
    const out = formatSubjectTitle(`${head}${EMOJI}bbbb`);
    expect(hasLoneSurrogate(out)).toBe(false);
    expect(out).toBe(`${head}${EMOJI}…`);
    expect(codePoints(out)).toBe(MAX_SUBJECT_TITLE_LENGTH);
  });

  it('reste bien formé quel que soit l’emplacement de l’emoji', () => {
    for (let at = 90; at < 105; at++) {
      const title = `${'a'.repeat(at)}${EMOJI}${'b'.repeat(10)}`;
      const out = formatSubjectTitle(title);
      expect(hasLoneSurrogate(out)).toBe(false);
      expect(codePoints(out)).toBeLessThanOrEqual(MAX_SUBJECT_TITLE_LENGTH);
    }
  });

  it('compte les points de code : 100 emojis passent, 101 sont coupés à 100', () => {
    expect(formatSubjectTitle(EMOJI.repeat(MAX_SUBJECT_TITLE_LENGTH))).toBe(
      EMOJI.repeat(MAX_SUBJECT_TITLE_LENGTH),
    );
    const out = formatSubjectTitle(EMOJI.repeat(MAX_SUBJECT_TITLE_LENGTH + 1));
    expect(out).toBe(`${EMOJI.repeat(MAX_SUBJECT_TITLE_LENGTH - 1)}…`);
    expect(codePoints(out)).toBe(MAX_SUBJECT_TITLE_LENGTH);
  });

  it('remplace un substitut isolé par une espace', () => {
    const out = formatSubjectTitle(`Tarte${char(0xd83d)}maison`);
    expect(out).toBe('Tarte maison');
    expect(hasLoneSurrogate(out)).toBe(false);
  });

  it.each([
    ['NUL', 0x0000],
    ['C0 (échappement)', 0x001b],
    ['DEL', 0x007f],
    ['NEL', 0x0085],
    ['espace de largeur nulle (U+200B)', 0x200b],
    ['marque gauche-droite (U+200E)', 0x200e],
    ['marque droite-gauche (U+200F)', 0x200f],
    ['contrôle de direction (U+202A)', 0x202a],
    ['contrôle de direction (U+202E)', 0x202e],
    ['isolat de direction (U+2066)', 0x2066],
    ['isolat de direction (U+2069)', 0x2069],
    ['séparateur de ligne (U+2028)', 0x2028],
  ])('remplace %s par une espace', (_nom, code) => {
    expect(formatSubjectTitle(`Tarte${char(code)}maison`)).toBe('Tarte maison');
    expect(formatSubjectTitle(`Tarte ${char(code)} maison`)).toBe(
      'Tarte maison',
    );
  });

  it('ne laisse aucun caractère de contrôle ni invisible dans le résultat', () => {
    const codes = [0x00, 0x07, 0x7f, 0x85, 0x200b, 0x200e, 0x202e, 0x2066];
    const hostile = codes.map((code) => `x${char(code)}`).join('');
    const out = formatSubjectTitle(hostile);
    expect(out).toBe('x x x x x x x x');
    for (const c of Array.from(out)) {
      const code = c.codePointAt(0) ?? 0;
      expect(isInvisibleOrControl(code)).toBe(false);
    }
  });

  it('garde les lettres accentuées et la ponctuation', () => {
    expect(formatSubjectTitle('Crème brûlée à l’œuf : « maison » !')).toBe(
      'Crème brûlée à l’œuf : « maison » !',
    );
  });
});

describe('EmailService.sendInsufficientStockEmail (#133)', () => {
  const originalFetch = global.fetch;
  let fetchMock: jest.Mock;

  beforeEach(() => {
    fetchMock = jest.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock;
  });

  afterEach(() => {
    global.fetch = originalFetch;
  });

  const sentSubject = (): string => {
    const [, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    return (JSON.parse(init.body) as { subject: string }).subject;
  };

  it('envoie un sujet sans retour à la ligne pour un titre qui en contient', async () => {
    await new EmailService().sendInsufficientStockEmail(
      'a@test.local',
      'Léa',
      'Tarte\r\nBcc: autre@test.local\n  maison',
      [],
    );
    const subject = sentSubject();
    expect(subject).not.toMatch(/[\r\n]/);
    expect(subject).toBe(
      'Stock insuffisant pour "Tarte Bcc: autre@test.local maison" — CookthatOne',
    );
  });

  it('plafonne le titre repris dans le sujet', async () => {
    await new EmailService().sendInsufficientStockEmail(
      'a@test.local',
      'Léa',
      'a'.repeat(200),
      [],
    );
    const subject = sentSubject();
    const title = subject.slice(
      'Stock insuffisant pour "'.length,
      subject.length - '" — CookthatOne'.length,
    );
    expect(title).toHaveLength(MAX_SUBJECT_TITLE_LENGTH);
    expect(subject).not.toMatch(/[\r\n]/);
  });
});
