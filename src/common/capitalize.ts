import { normalizeText } from './normalize-text';

// Règle de casse des titres de recette et des noms d'ingrédient : texte en forme
// NFC sans caractère de contrôle (voir `normalizeText`), espaces normalisés,
// première lettre en majuscule, reste du texte inchangé (un nom propre ou un
// sigle n'est jamais mis en minuscule). Utilisée par le décorateur
// `@Capitalize()` ; destinée aussi à l'import de recette par URL.
export function capitalizeFirst(value: string): string {
  const text = normalizeText(value).trim().replace(/\s+/g, ' ');
  if (text === '') {
    return text;
  }
  // Premier point de code, pas premier octet : un caractère hors plan de base
  // occupe deux unités UTF-16.
  const first = String.fromCodePoint(text.codePointAt(0) as number);
  const upper = first.toLocaleUpperCase('fr');
  // « ß » donnerait « SS » et « ﬁ » « FI » : on ne modifie pas le texte saisi
  // quand la majuscule s'écrit avec plusieurs caractères.
  if (Array.from(upper).length !== 1) {
    return text;
  }
  // Une majuscule peut se composer avec l'accent combinant qui la suit : on
  // renormalise le résultat pour qu'il reste en forme NFC.
  return normalizeText(upper + text.slice(first.length));
}
