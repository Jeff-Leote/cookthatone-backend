import { plainToInstance } from 'class-transformer';
import { NormalizeText } from './normalize-text.decorator';

class Dto {
  @NormalizeText()
  value: unknown;
}

const normaliser = (value: unknown): unknown =>
  plainToInstance(Dto, { value }).value;

describe('NormalizeText', () => {
  it('retire les contrôles et met le texte en forme NFC', () => {
    expect(normaliser('a\u0000b')).toBe('ab');
    expect(normaliser('cre\u0300me')).toBe('crème');
  });

  it('ne touche ni aux espaces, ni à la casse, ni au balisage', () => {
    expect(normaliser('  Ail  <b>ROSE</b> ')).toBe('  Ail  <b>ROSE</b> ');
  });

  it('garde un emoji composé intact', () => {
    const famille = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
    expect(normaliser(famille)).toBe(famille);
  });

  it.each([[42], [null], [undefined], [true], [['a\u0000']]])(
    'laisse la valeur non chaîne %j à la validation',
    (value) => {
      expect(normaliser(value)).toEqual(value);
    },
  );
});
