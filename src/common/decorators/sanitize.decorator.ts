import { Transform } from 'class-transformer';
import sanitizeHtml from 'sanitize-html';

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
function nettoyerUnePasse(texte: string): string {
  const html = sanitizeHtml(texte.replace(/&/g, '&amp;'), {
    allowedTags: [],
    allowedAttributes: {},
  });
  return html.replace(/&(?:amp|lt|gt);/g, (entite) => ENTITES[entite]).trim();
}

// Retire tout balisage HTML d'un texte libre et rend du texte brut. Le retrait
// d'une balise peut rapprocher deux « < » ou « > » isolés et en reformer une :
// on recommence jusqu'à ce que le texte ne change plus, donc le résultat ne
// contient jamais de début de balise.
export function sanitizeText(valeur: string): string {
  let courant = valeur;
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
