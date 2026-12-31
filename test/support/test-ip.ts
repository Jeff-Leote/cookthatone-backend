// Adresses IP sources des suites e2e (en-tête `X-Forwarded-For`).
//
// Le limiteur global tolère 30 requêtes par minute et par IP. Les suites donnent
// donc une IP différente à chaque requête, ou une IP fixe quand elles mesurent le
// limiteur lui-même. Chaque suite reçoit ici un « second octet » qui lui est
// propre : ses adresses sont `10.<préfixe>.x.y`.
//
// Le registre est écrit à la main plutôt que dérivé du nom du fichier (un hachage
// peut entrer en collision, et un renommage changerait l'adresse sans prévenir).
// L'unicité est vérifiée à l'import ci-dessous, et par
// `src/common/e2e-ip-ranges.spec.ts` (lancé par `npm test`) qui contrôle aussi
// qu'aucune suite n'écrit d'adresse en dur.
//
// Nouvelle suite : choisir un nombre libre (jamais un préfixe réservé), l'ajouter
// ici avec le nom du fichier sans `.e2e-spec.ts`, puis utiliser `ipSource` ou
// `fixedIp`.

export const IP_PREFIXES = {
  'recipes-source-url': 1,
  'recipe-import': 2,
  'recipe-import-confirm': 3,
  'calendar-ownership': 4,
  'length-limits': 5,
  'ingredient-ownership': 6,
  'validation-concurrente': 7,
  'ecritures-stock-simultanees': 8,
  'restitution-unite-stock': 9,
  capitalize: 10,
  'sanitize-entites': 11,
  'suppression-repas-valide': 12,
  cors: 14,
  'plafond-lignes-recette': 15,
  'limiteur-message': 16,
  'normalisation-textes': 17,
  'ingredient-rename': 18,
  throttle: 19,
  'recipe-import-throttle': 20,
  'recipe-import-confirm-throttle': 21,
  'regeneration-courses-simultanee': 22,
  'plafond-ajout-ingredient': 23,
} as const satisfies Record<string, number>;

// Préfixes déjà attribués à des suites qui ne sont pas encore sur cette branche :
// 13 pour les deux suites de la PR #162 (ticket #145). À retirer d'ici le jour où
// ces suites entrent dans `IP_PREFIXES`.
export const RESERVED_IP_PREFIXES: readonly number[] = [13];

export type SuiteName = keyof typeof IP_PREFIXES;

const MAX_OCTET = 255;

function isOctet(value: number): boolean {
  return Number.isInteger(value) && value >= 0 && value <= MAX_OCTET;
}

// Rend la liste des erreurs du registre (vide si le registre est valide).
export function findPrefixProblems(
  registry: Record<string, number>,
  reserved: readonly number[] = [],
): string[] {
  const problems: string[] = [];
  const owners = new Map<number, string>();
  for (const [suite, prefix] of Object.entries(registry)) {
    if (!isOctet(prefix)) {
      problems.push(`${suite} : préfixe ${prefix} hors de 0 à ${MAX_OCTET}`);
      continue;
    }
    if (reserved.includes(prefix)) {
      problems.push(`${suite} : préfixe ${prefix} réservé`);
    }
    const other = owners.get(prefix);
    if (other !== undefined) {
      problems.push(`${suite} et ${other} : préfixe ${prefix} en double`);
    } else {
      owners.set(prefix, suite);
    }
  }
  return problems;
}

const problems = findPrefixProblems(IP_PREFIXES, RESERVED_IP_PREFIXES);
if (problems.length > 0) {
  throw new Error(
    `Registre des plages IP e2e invalide : ${problems.join(' ; ')}`,
  );
}

// Une IP différente à chaque appel : `10.<préfixe>.0.0`, `10.<préfixe>.0.1`, etc.
// (65 536 adresses par suite).
export function ipSource(suite: SuiteName): () => string {
  const prefix = IP_PREFIXES[suite];
  let count = 0;
  return () => {
    if (count > 0xffff) {
      throw new Error(`Plus d'adresse IP disponible pour la suite ${suite}`);
    }
    const ip = `10.${prefix}.${count >> 8}.${count & MAX_OCTET}`;
    count++;
    return ip;
  };
}

// Une IP fixe `10.<préfixe>.0.<hôte>`, pour les suites qui mesurent le limiteur
// (même adresse répétée) ou qui comparent deux adresses. À ne pas mélanger avec
// `ipSource` dans une même suite : le compteur de celui-ci repasse par `0.<hôte>`.
export function fixedIp(suite: SuiteName, host: number): string {
  if (!isOctet(host)) {
    throw new Error(`Numéro d'hôte invalide : ${host}`);
  }
  return `10.${IP_PREFIXES[suite]}.0.${host}`;
}
