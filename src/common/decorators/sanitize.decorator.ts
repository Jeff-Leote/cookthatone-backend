import { Transform } from 'class-transformer';
import sanitizeHtml from 'sanitize-html';
import { normalizeText } from '../normalize-text';

const ENTITES: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
};

// Garde-fou : une valeur qui ne se stabilise pas est traitée en dernier recours.
const PASSES_MAX = 10;

// sanitize-html renvoie du HTML : il décode les entités de l'entrée puis
// réencode « & », « < » et « > » dans le texte. On échappe donc d'abord les
// « & » saisis pour que le texte traverse le nettoyeur à l'identique, puis on
// décode en une seule passe (jamais deux remplacements successifs : « &amp;lt; »
// serait décodé deux fois).
//
// Le texte d'entrée est déjà normalisé (voir `sanitizeText`) ; on le normalise
// de nouveau en sortie, car le retrait d'une balise ou d'un invisible peut
// rapprocher une lettre et un accent combinant qui, écrits côte à côte, ne
// sont plus en forme NFC.
function nettoyerUnePasse(texte: string): string {
  const html = sanitizeHtml(texte.replace(/&/g, '&amp;'), {
    allowedTags: [],
    allowedAttributes: {},
  });
  return normalizeText(
    html.replace(/&(?:amp|lt|gt);/g, (entite) => ENTITES[entite]),
  ).trim();
}

// Retire tout balisage HTML d'un texte libre et rend du texte brut, en forme
// NFC et sans caractère de contrôle (voir `normalizeText`). La normalisation
// précède le retrait du balisage : certains caractères deviennent des lettres
// ASCII en NFC (le signe kelvin U+212A donne « K »), donc « <K » ne doit pas
// naître après coup. Le retrait d'une balise peut rapprocher deux « < » ou « > »
// isolés et en reformer une : on recommence jusqu'à ce que le texte ne change
// plus, donc le résultat ne contient jamais de début de balise.
export function sanitizeText(valeur: string): string {
  let courant = normalizeText(valeur);
  for (let i = 0; i < PASSES_MAX; i++) {
    const suivant = nettoyerUnePasse(courant);
    if (suivant === courant || !suivant.includes('<')) return suivant;
    courant = suivant;
  }
  return courant.replace(/[<>]/g, ' ').trim();
}

// Retire tout balisage HTML des champs texte libres (titre, description,
// instruction...) avant que la valeur n'atteigne la validation puis la base :
// aucune fonctionnalité du projet n'a besoin de stocker du HTML, donc on ne
// laisse jamais passer <script>, onerror=, etc. plutôt que de les échapper
// seulement à l'affichage. Le texte enregistré est du texte brut, sans entités :
// les sorties qui produisent du HTML échappent leurs variables (escapeHtml dans
// email.service.ts et auth.controller.ts) et React échappe à l'affichage.
export function Sanitize(): PropertyDecorator {
  return Transform(({ value }: { value: unknown }): unknown =>
    typeof value === 'string' ? sanitizeText(value) : value,
  );
}
