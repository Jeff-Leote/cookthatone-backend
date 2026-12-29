import sanitizeHtml from 'sanitize-html';
import { cleanText } from './text';

jest.mock('sanitize-html', () => {
  const actual =
    jest.requireActual<(html: string, options: object) => string>(
      'sanitize-html',
    );
  return { __esModule: true, default: jest.fn(actual) };
});

const sanitizeMock = sanitizeHtml as unknown as jest.Mock;

describe('cleanText : appels à sanitize-html', () => {
  beforeEach(() => {
    sanitizeMock.mockClear();
  });

  it.each([['2 œufs'], ['Mélanger la farine et le lait'], ['1/2 c. à café']])(
    'n’appelle pas sanitize-html pour %j (ni « < » ni « & »)',
    (text) => {
      expect(cleanText(text, 200)).toBe(text);
      expect(sanitizeMock).not.toHaveBeenCalled();
    },
  );

  it.each([['<b>gras</b>'], ['Tom &amp; Jerry'], ['5 < 6']])(
    'appelle sanitize-html pour %j',
    (text) => {
      cleanText(text, 200);
      expect(sanitizeMock).toHaveBeenCalled();
    },
  );

  it('n’appelle pas sanitize-html au-delà du plafond de balises', () => {
    cleanText('<b>'.repeat(500), 2000);
    expect(sanitizeMock).not.toHaveBeenCalled();
  });

  it('ne lui donne jamais plus que la borne d’entrée', () => {
    cleanText(`<b>${'a'.repeat(100000)}</b>`, 100);
    for (const call of sanitizeMock.mock.calls as string[][]) {
      expect(call[0].length).toBeLessThanOrEqual(100 * 2 + 200);
    }
  });
});
