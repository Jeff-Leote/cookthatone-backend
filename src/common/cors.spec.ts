import { corsOptions, DEFAULT_CORS_ORIGIN } from './cors';

describe('corsOptions', () => {
  const origineInitiale = process.env.CORS_ORIGIN;

  afterEach(() => {
    if (origineInitiale === undefined) {
      delete process.env.CORS_ORIGIN;
    } else {
      process.env.CORS_ORIGIN = origineInitiale;
    }
  });

  it('expose Retry-After au navigateur', () => {
    expect(corsOptions('https://app.example.test').exposedHeaders).toEqual([
      'Retry-After',
    ]);
  });

  it("garde l'origine configurée, y compris une liste séparée par des virgules", () => {
    expect(corsOptions('https://a.example.test').origin).toEqual([
      'https://a.example.test',
    ]);
    expect(
      corsOptions('https://a.example.test,https://b.example.test').origin,
    ).toEqual(['https://a.example.test', 'https://b.example.test']);
  });

  it("lit CORS_ORIGIN par défaut, puis retombe sur l'origine locale", () => {
    process.env.CORS_ORIGIN = 'https://env.example.test';
    expect(corsOptions().origin).toEqual(['https://env.example.test']);

    delete process.env.CORS_ORIGIN;
    expect(corsOptions().origin).toEqual([DEFAULT_CORS_ORIGIN]);
  });
});
