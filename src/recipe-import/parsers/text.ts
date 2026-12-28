import sanitizeHtml from 'sanitize-html';
import { normalizeText } from '../../common/normalize-text';

const SANITIZE_OPTIONS = { allowedTags: [], allowedAttributes: {} };

// Les fins de bloc deviennent des sauts de ligne avant le retrait du balisage,
// sinon « <p>a</p><p>b</p> » deviendrait « ab ». Les quantificateurs sont
// bornés : sans « > » de fermeture, un motif ouvert (« [^>]* ») relirait tout
// le reste du texte à chaque « < » (temps quadratique).
const BLOCK_TAG_SOURCE = String.raw`<\s{0,10}(?:br|\/p|\/li|\/div|\/h[1-6])\b[^>]{0,100}>`;
const BLOCK_BREAKS = new RegExp(BLOCK_TAG_SOURCE, 'gi');
/** Séparateur de segments (ligne ou fin de bloc) pour découper avant tout assainissement. */
export const SEGMENT_BREAK = new RegExp(
  String.raw`\r?\n|${BLOCK_TAG_SOURCE}`,
  'i',
);
// Une balise « normale » : bornée aussi, et sans « < » ni « > » à l'intérieur.
const SIMPLE_TAG = /<[^<>]{0,200}>/g;

// Au-delà de ce nombre de « < », le texte n'est plus du HTML plausible : il est
// traité comme du texte brut, sans passer par sanitize-html (dont le temps croît
// plus vite que la taille sur des balises imbriquées).
const MAX_MARKUP_CHARS = 100;
// Chaque passe décode un niveau d'entités ; on repasse jusqu'à stabilité.
const MAX_PASSES = 6;

function isForbiddenCode(code: number): boolean {
  return (
    (code <= 0x1f && code !== 0x0a && code !== 0x09) ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    code === 0x2060 ||
    (code >= 0x2066 && code <= 0x2069) ||
    code === 0xfeff
  );
}

function stripForbiddenChars(text: string): string {
  let result = '';
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    result += isForbiddenCode(code) ? ' ' : text[i];
  }
  return result;
}

// sanitize-html renvoie du texte échappé (« & », « < », « > ») : on le remet en
// clair, la valeur étant du texte brut et non du HTML.
function unescapeText(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&');
}

// Compte les « < » en s'arrêtant au-delà du plafond.
function exceedsMarkupLimit(text: string): boolean {
  let count = 0;
  let index = text.indexOf('<');
  while (index !== -1) {
    if (++count > MAX_MARKUP_CHARS) return true;
    index = text.indexOf('<', index + 1);
  }
  return false;
}

// Une passe de retrait du balisage et de décodage d'un niveau d'entités.
function removeMarkupOnce(text: string): string {
  if (exceedsMarkupLimit(text)) {
    // Retrait linéaire (motifs bornés), sans sanitize-html.
    return unescapeText(text.replace(SIMPLE_TAG, ' '));
  }
  return unescapeText(
    sanitizeHtml(text.replace(BLOCK_BREAKS, '\n'), SANITIZE_OPTIONS),
  );
}

function removeMarkup(value: string): string {
  let text = value;
  for (let pass = 0; pass < MAX_PASSES; pass++) {
    // Sans « < » ni « & », il n'y a ni balisage ni entité : rien à faire.
    if (!/[<&]/.test(text)) break;
    const next = removeMarkupOnce(text);
    if (next === text) break;
    text = next;
  }
  // Ce qui reste n'est plus du balisage reconnu (valeur encodée trop de fois,
  // « < » isolé) : on neutralise les chevrons pour qu'aucune balise littérale
  // ne parte dans le brouillon.
  return text.replace(/[<>]/g, ' ');
}

function truncate(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  let cut = text.slice(0, maxLength);
  const last = cut.charCodeAt(cut.length - 1);
  // Ne coupe pas une paire de substituts en deux.
  if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
  // La coupe peut tomber au milieu d'un drapeau (tags sans U+E007F) ou d'un
  // emoji joint : on repasse la normalisation pour que le résultat soit stable.
  return normalizeText(cut).trimEnd();
}

export interface CleanTextOptions {
  /** Conserve les sauts de ligne (description, étapes). */
  multiline?: boolean;
}

/**
 * Rend un texte venu d'une page web exploitable comme donnée : balisage retiré,
 * entités décodées, caractères invisibles ou de contrôle remplacés par une
 * espace, forme NFC, espaces normalisés, longueur bornée. Une valeur qui n'est
 * pas une chaîne donne ''.
 */
export function cleanText(
  value: unknown,
  maxLength: number,
  options: CleanTextOptions = {},
): string {
  if (typeof value !== 'string') return '';
  // Borne l'entrée avant toute expression régulière : le reste serait rejeté de
  // toute façon, et le coût du retrait du balisage dépend de la taille.
  let text = removeMarkup(value.slice(0, maxLength * 2 + 200));
  // Les invisibles sont déjà devenus des espaces : reste la forme NFC, avant le
  // calcul des espaces et de la longueur (NFC peut allonger un texte). Le texte
  // rendu est ainsi inchangé par `sanitizeText`, appliqué ensuite à la création.
  text = normalizeText(stripForbiddenChars(text));
  if (options.multiline) {
    text = text
      .split('\n')
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter((line) => line !== '')
      .join('\n');
  } else {
    text = text.replace(/\s+/g, ' ').trim();
  }
  return truncate(text, maxLength);
}
