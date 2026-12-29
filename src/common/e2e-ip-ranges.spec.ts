import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  fixedIp,
  findPrefixProblems,
  IP_PREFIXES,
  ipSource,
  RESERVED_IP_PREFIXES,
} from '../../test/support/test-ip';

// Garde-fou des suites e2e (#157) : chacune a son propre second octet d'adresse IP
// (`10.<préfixe>.x.y`), attribué dans `test/support/test-ip.ts`. Ce fichier tourne
// avec `npm test` : il n'a besoin ni de base de données ni de Redis.
const TEST_DIR = join(__dirname, '..', '..', 'test');
const SUFFIX = '.e2e-spec.ts';

const suites = readdirSync(TEST_DIR)
  .filter((file) => file.endsWith(SUFFIX))
  .map((file) => ({
    name: file.slice(0, -SUFFIX.length),
    source: readFileSync(join(TEST_DIR, file), 'utf8'),
  }));

describe('Plages IP des suites e2e (registre)', () => {
  it('le registre réel est valide : aucun préfixe en double, réservé ou hors de 0 à 255', () => {
    expect(findPrefixProblems(IP_PREFIXES, RESERVED_IP_PREFIXES)).toEqual([]);
  });

  it('refuse deux suites qui partagent un préfixe', () => {
    expect(findPrefixProblems({ a: 4, b: 5, c: 4 })).toEqual([
      'c et a : préfixe 4 en double',
    ]);
  });

  it('refuse un préfixe réservé', () => {
    expect(findPrefixProblems({ a: 13, b: 14 }, [13])).toEqual([
      'a : préfixe 13 réservé',
    ]);
  });

  it.each([-1, 256, 1.5, Number.NaN])('refuse le préfixe %p', (prefix) => {
    expect(findPrefixProblems({ a: prefix })).toHaveLength(1);
  });

  it('accepte les bornes 0 et 255', () => {
    expect(findPrefixProblems({ a: 0, b: 255 })).toEqual([]);
  });

  it('réserve le préfixe 13 (PR #162, ticket #145)', () => {
    expect(RESERVED_IP_PREFIXES).toContain(13);
    expect(Object.values(IP_PREFIXES)).not.toContain(13);
  });

  it('garde les préfixes déjà utilisés par les suites existantes', () => {
    expect(IP_PREFIXES).toMatchObject({
      'recipes-source-url': 1,
      'recipe-import': 2,
      'recipe-import-confirm': 3,
      'calendar-ownership': 4,
      'length-limits': 5,
      'ingredient-ownership': 6,
      'validation-concurrente': 7,
      'ecritures-stock-simultanees': 8,
      'restitution-unite-stock': 9,
      'suppression-repas-valide': 12,
      cors: 14,
      'plafond-lignes-recette': 15,
      'limiteur-message': 16,
    });
  });
});

describe("Générateurs d'adresses IP des suites e2e", () => {
  it('ipSource compte à partir de 10.<préfixe>.0.0 et passe au troisième octet après 256', () => {
    const next = ipSource('capitalize');
    const prefix = IP_PREFIXES.capitalize;
    expect(next()).toBe(`10.${prefix}.0.0`);
    expect(next()).toBe(`10.${prefix}.0.1`);
    for (let i = 2; i < 256; i++) next();
    expect(next()).toBe(`10.${prefix}.1.0`);
  });

  it('ipSource ne rend jamais deux fois la même adresse sur ses 65 536 appels, puis refuse', () => {
    const next = ipSource('cors');
    const seen = new Set<string>();
    for (let i = 0; i < 65536; i++) seen.add(next());
    expect(seen.size).toBe(65536);
    expect(() => next()).toThrow("Plus d'adresse IP disponible");
  });

  it('deux sources de suites différentes ne partagent aucune adresse', () => {
    const a = ipSource('capitalize');
    const b = ipSource('sanitize-entites');
    const first = new Set(Array.from({ length: 1000 }, () => a()));
    for (let i = 0; i < 1000; i++) expect(first.has(b())).toBe(false);
  });

  it('deux sources de la même suite sont indépendantes (chacune repart de zéro)', () => {
    expect(ipSource('capitalize')()).toBe(ipSource('capitalize')());
  });

  it("fixedIp rend 10.<préfixe>.0.<hôte> (mêmes adresses qu'avant pour cors et limiteur-message)", () => {
    expect(fixedIp('cors', 1)).toBe('10.14.0.1');
    expect(fixedIp('cors', 2)).toBe('10.14.0.2');
    expect(fixedIp('limiteur-message', 3)).toBe('10.16.0.3');
  });

  it.each([-1, 256, 0.5])("fixedIp refuse l'hôte %p", (host) => {
    expect(() => fixedIp('cors', host)).toThrow("Numéro d'hôte invalide");
  });
});

describe('Suites e2e : aucune adresse IP en dur', () => {
  // `10.5.` ou `10.${…}.` : le début d'une adresse écrite à la main.
  const HARD_CODED_IP = /(?<![\w.])10\.(?:\d{1,3}|\$\{[^}]*\})\./;
  const HELPER_CALL = /\b(?:ipSource|fixedIp)\(\s*'([^']+)'/g;

  it('trouve les fichiers e2e', () => {
    expect(suites.length).toBeGreaterThan(20);
  });

  it("aucun fichier e2e n'écrit d'adresse 10.x. à la main", () => {
    const offenders = suites
      .filter((suite) => HARD_CODED_IP.test(suite.source))
      .map((suite) => suite.name);
    expect(offenders).toEqual([]);
  });

  it("tout fichier qui pose X-Forwarded-For passe par l'utilitaire, avec son propre nom", () => {
    const offenders = suites
      .filter((suite) => suite.source.includes('X-Forwarded-For'))
      .filter((suite) => {
        const used = [...suite.source.matchAll(HELPER_CALL)].map(
          (match) => match[1],
        );
        return (
          !suite.source.includes("from './support/test-ip'") ||
          used.length === 0 ||
          used.some((name) => name !== suite.name) ||
          !(suite.name in IP_PREFIXES)
        );
      })
      .map((suite) => suite.name);
    expect(offenders).toEqual([]);
  });

  it('chaque entrée du registre correspond à un fichier e2e existant', () => {
    const files = new Set(suites.map((suite) => suite.name));
    const orphans = Object.keys(IP_PREFIXES).filter((name) => !files.has(name));
    expect(orphans).toEqual([]);
  });
});
