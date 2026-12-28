import { isInvisibleOrControl } from './invisible-chars';

const TABULATION = 0x09;
const SAUT_DE_LIGNE = 0x0a;
const RETOUR_CHARIOT = 0x0d;
const JOINT_DE_LARGEUR_NULLE = 0x200d;
const SELECTEUR_EMOJI = 0xfe0f;
const ENCADREMENT_TOUCHE = 0x20e3;
const DRAPEAU_NOIR = 0x1f3f4;
const PREMIER_TAG_ASCII = 0xe0020;
const DERNIER_TAG_ASCII = 0xe007e;
const FIN_DE_TAGS = 0xe007f;

const EMOJI_DE_PRESENTATION = /^\p{Emoji_Presentation}$/u;
const MODIFICATEUR = /^\p{Emoji_Modifier}$/u;
const PICTOGRAMME = /^\p{Extended_Pictographic}$/u;
const BASE_DE_TOUCHE = /^[0-9#*]$/;
const SUBSTITUT = /\p{Surrogate}/u;

function correspond(motif: RegExp, code: number): boolean {
  return code > 0 && motif.test(String.fromCodePoint(code));
}

// Vrai si la chaîne ne contient aucun substitut isolé (équivalent de
// `String.prototype.isWellFormed`, absent de la bibliothèque TypeScript du
// projet). Avec le drapeau « u », une paire valide n'est pas un substitut.
export function isWellFormedString(valeur: string): boolean {
  return !SUBSTITUT.test(valeur);
}

// Invisibles qui ne figurent pas dans `invisible-chars.ts`, sans effet à
// l'affichage ou trompeurs : trait d'union conditionnel, joint de graphèmes,
// marques de direction, opérateurs invisibles, caractères de remplissage
// (braille vide, hangul), ancrages d'annotation, « tags » Unicode (voir
// `finDeDrapeau` pour les drapeaux de région) et sélecteurs de variation (sauf
// U+FE0F, traité à part). Liste propre à ce fichier : `IsHttpUrl` garde la
// sienne.
function estInvisibleSupplementaire(code: number): boolean {
  return (
    code === 0xad ||
    code === 0x34f ||
    code === 0x61c ||
    code === 0x115f ||
    code === 0x1160 ||
    code === 0x180e ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x2061 && code <= 0x2064) ||
    code === 0x2800 ||
    code === 0x3164 ||
    code === 0xffa0 ||
    (code >= 0xfff9 && code <= 0xfffb) ||
    (code >= 0xfe00 && code <= 0xfe0e) ||
    (code >= 0xe0000 && code <= 0xe007f) ||
    (code >= 0xe0100 && code <= 0xe01ef)
  );
}

// Les trois seuls drapeaux de région qui existent comme emojis : le drapeau noir
// U+1F3F4 suivi des tags de « gbeng » (Angleterre), « gbsct » (Écosse) ou
// « gbwls » (Pays de Galles), puis de U+E007F. Une suite de tags libre pourrait
// cacher un texte entier (des tags ASCII s'affichent comme rien) : aucune autre
// n'est conservée.
const TAGS_DES_DRAPEAUX: readonly (readonly number[])[] = [
  [0xe0067, 0xe0062, 0xe0065, 0xe006e, 0xe0067],
  [0xe0067, 0xe0062, 0xe0073, 0xe0063, 0xe0074],
  [0xe0067, 0xe0062, 0xe0077, 0xe006c, 0xe0073],
];

// Renvoie l'index qui suit U+E007F si les tags qui commencent à `index` (le
// drapeau noir juste avant) forment l'un des trois drapeaux, sinon `index`. Tout
// autre tag est retiré.
function finDeDrapeau(texte: string, index: number): number {
  for (const tags of TAGS_DES_DRAPEAUX) {
    let position = index;
    const identiques = tags.every((tag) => {
      if (texte.codePointAt(position) !== tag) return false;
      position += 2;
      return true;
    });
    if (identiques && texte.codePointAt(position) === FIN_DE_TAGS) {
      return position + 2;
    }
  }
  return index;
}

// Ce qui précède le caractère examiné, dans le texte d'origine, et l'état de la
// suite d'emojis en cours.
interface Contexte {
  precedent: number;
  avantPrecedent: number;
  // La suite en cours (jointe par U+200D) contient déjà un emoji de
  // présentation, un modificateur de teinte ou un pictogramme suivi de U+FE0F.
  suiteEmoji: boolean;
  // Index qui suit le dernier tag d'un drapeau de région conservé.
  finDrapeau: number;
}

// Le joint de largeur nulle (U+200D) assemble les emojis composés (famille,
// couple, profession, drapeau arc-en-ciel, cœur en flammes) : le retirer les
// casserait en plusieurs emojis. Il est conservé si ses deux voisins sont des
// pictogrammes (à gauche, éventuellement suivi de U+FE0F ; ou un modificateur de
// teinte) et que la suite comporte un élément de présentation emoji : emoji de
// présentation, U+FE0F, teinte. « © » + joint + « © » n'en a aucun : le joint
// est retiré comme tout autre invisible.
function estJointConserve(
  texte: string,
  index: number,
  contexte: Contexte,
): boolean {
  const { precedent, avantPrecedent } = contexte;
  const gaucheValide =
    correspond(PICTOGRAMME, precedent) ||
    correspond(MODIFICATEUR, precedent) ||
    (precedent === SELECTEUR_EMOJI && correspond(PICTOGRAMME, avantPrecedent));
  const droite = texte.codePointAt(index + 1) ?? 0;
  if (!gaucheValide || !correspond(PICTOGRAMME, droite)) return false;
  return (
    contexte.suiteEmoji ||
    correspond(EMOJI_DE_PRESENTATION, droite) ||
    texte.charCodeAt(index + 1 + (droite > 0xffff ? 2 : 1)) === SELECTEUR_EMOJI
  );
}

// `contexte` décrit le texte d'origine avant `index`. Tout ce qui est conservé
// a son voisin de gauche conservé (un pictogramme ou un emoji n'est jamais
// retiré, un U+FE0F conservé suit un pictogramme, un tag conservé suit le
// drapeau noir ou un tag), donc repasser le texte dans la fonction ne change
// rien.
function doitEtreRetire(
  texte: string,
  index: number,
  code: number,
  contexte: Contexte,
): boolean {
  if (
    code === TABULATION ||
    code === SAUT_DE_LIGNE ||
    code === RETOUR_CHARIOT
  ) {
    return false;
  }
  // Substitut isolé (le JSON peut en porter) : pas du texte.
  if (code >= 0xd800 && code <= 0xdfff) return true;
  if (code === SELECTEUR_EMOJI) {
    if (correspond(PICTOGRAMME, contexte.precedent)) return false;
    // Touche de clavier (« 1 », U+FE0F, U+20E3).
    const touche =
      correspond(BASE_DE_TOUCHE, contexte.precedent) &&
      texte.charCodeAt(index + 1) === ENCADREMENT_TOUCHE;
    return !touche;
  }
  if (code === JOINT_DE_LARGEUR_NULLE) {
    return !estJointConserve(texte, index, contexte);
  }
  if (code >= PREMIER_TAG_ASCII && code <= FIN_DE_TAGS) {
    return index >= contexte.finDrapeau;
  }
  return isInvisibleOrControl(code) || estInvisibleSupplementaire(code);
}

// Met à jour la suite d'emojis après le caractère `code`, conservé ou non.
function suiteApres(
  code: number,
  retire: boolean,
  contexte: Contexte,
): boolean {
  if (retire) return false;
  if (code === JOINT_DE_LARGEUR_NULLE) return contexte.suiteEmoji;
  // Texte courant : le premier pictogramme est « © » (U+00A9).
  if (code < 0xa9) return false;
  if (code === SELECTEUR_EMOJI || correspond(MODIFICATEUR, code)) return true;
  if (correspond(PICTOGRAMME, code)) {
    const prolonge =
      contexte.precedent === JOINT_DE_LARGEUR_NULLE && contexte.suiteEmoji;
    return prolonge || correspond(EMOJI_DE_PRESENTATION, code);
  }
  return false;
}

// Retire les caractères de contrôle, les invisibles et les substituts isolés,
// sauf la tabulation et les retours à la ligne.
function retirerInvisibles(texte: string): string {
  let resultat = '';
  let debut = 0;
  let i = 0;
  const contexte: Contexte = {
    precedent: 0,
    avantPrecedent: 0,
    suiteEmoji: false,
    finDrapeau: 0,
  };
  while (i < texte.length) {
    const code = texte.codePointAt(i) ?? 0;
    const longueur = code > 0xffff ? 2 : 1;
    // Premier tag juste après le drapeau noir : la suite est-elle un drapeau ?
    if (
      contexte.precedent === DRAPEAU_NOIR &&
      code >= PREMIER_TAG_ASCII &&
      code <= DERNIER_TAG_ASCII
    ) {
      contexte.finDrapeau = finDeDrapeau(texte, i);
    }
    // ASCII imprimable : rien à retirer, le cas de presque tous les caractères.
    const imprime = code > 0x1f && code < 0x7f;
    const retire = !imprime && doitEtreRetire(texte, i, code, contexte);
    if (retire) {
      resultat += texte.slice(debut, i);
      debut = i + longueur;
    }
    contexte.suiteEmoji = suiteApres(code, retire, contexte);
    contexte.avantPrecedent = contexte.precedent;
    contexte.precedent = code;
    i += longueur;
  }
  return resultat + texte.slice(debut);
}

// Forme de référence d'un texte saisi : caractères de contrôle et invisibles
// retirés (PostgreSQL refuse le caractère nul), substituts isolés retirés, puis
// forme NFC. Deux écritures d'un même accent (« é » composé ou « e » suivi de
// U+0301) donnent le même texte. NFC seulement, jamais NFKC : celle-ci
// réécrirait « ﬁ », « ² » ou « ① » et changerait le sens du texte saisi. Ni
// espaces ni casse ne sont touchés : c'est à l'appelant de les traiter.
// Idempotente.
//
// Fonction unique pour le nettoyage des textes (`@Sanitize()`, `capitalizeFirst`,
// import) et pour toute clé de rapprochement construite sur un texte saisi.
export function normalizeText(valeur: string): string {
  return retirerInvisibles(valeur).normalize('NFC');
}
