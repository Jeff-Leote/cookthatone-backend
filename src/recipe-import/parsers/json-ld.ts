export type JsonObject = Record<string, unknown>;

const MAX_BLOCKS = 30;
const MAX_NODES = 20000;
const MAX_DEPTH = 12;

export function isRecord(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Types d'un nœud JSON-LD en minuscules, sans préfixe (« schema:Recipe » donne « recipe »). */
export function typesOf(node: JsonObject): string[] {
  const raw = node['@type'];
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .filter((item): item is string => typeof item === 'string')
    .map((item) => (item.split(/[/#:]/).pop() ?? '').trim().toLowerCase());
}

/** Contenu des balises `<script type="application/ld+json">`, dans l'ordre du document. */
export function extractJsonLdBlocks(html: string): string[] {
  const blocks: string[] = [];
  const opening = /<script\b/gi;
  const closing = /<\/script\s*>/gi;
  let match: RegExpExecArray | null;

  while (blocks.length < MAX_BLOCKS && (match = opening.exec(html))) {
    const tagEnd = findTagEnd(html, match.index + match[0].length);
    if (tagEnd === -1) break;
    const attributes = html.slice(match.index + match[0].length, tagEnd);
    closing.lastIndex = tagEnd + 1;
    const close = closing.exec(html);
    // Sans balise fermante, aucune suivante n'en aura une non plus.
    if (!close) break;
    if (isJsonLdType(attributes)) {
      blocks.push(html.slice(tagEnd + 1, close.index));
    }
    opening.lastIndex = close.index + close[0].length;
  }
  return blocks;
}

// Fin de la balise ouvrante, en ignorant un « > » écrit entre guillemets.
function findTagEnd(html: string, from: number): number {
  let quote: string | null = null;
  for (let i = from; i < html.length; i++) {
    const char = html[i];
    if (quote) {
      if (char === quote) quote = null;
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === '>') {
      return i;
    }
  }
  return -1;
}

function isJsonLdType(attributes: string): boolean {
  const match = /(?:^|\s)type\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/i.exec(
    attributes,
  );
  const value = match?.[1] ?? match?.[2] ?? match?.[3] ?? '';
  return value.split(';')[0].trim().toLowerCase() === 'application/ld+json';
}

function parseBlock(block: string): unknown {
  let text = block.trim().replace(/^\uFEFF/, '');
  const cdata = /^<!\[CDATA\[([\s\S]*)\]\]>$/.exec(text);
  if (cdata) text = cdata[1];
  try {
    return JSON.parse(text) as unknown;
  } catch {
    // Un bloc invalide n'empêche pas de lire les suivants.
    return undefined;
  }
}

function searchRecipe(
  node: unknown,
  depth: number,
  budget: { nodes: number },
): JsonObject | null {
  if (depth > MAX_DEPTH || budget.nodes-- <= 0) return null;
  if (Array.isArray(node)) {
    for (const item of node) {
      const found = searchRecipe(item, depth + 1, budget);
      if (found) return found;
    }
    return null;
  }
  if (!isRecord(node)) return null;
  if (typesOf(node).includes('recipe')) return node;
  for (const key of Object.keys(node)) {
    if (key === '@context') continue;
    const found = searchRecipe(node[key], depth + 1, budget);
    if (found) return found;
  }
  return null;
}

/**
 * Première recette `schema.org/Recipe` trouvée dans les blocs JSON-LD de la
 * page (objet, tableau, `@graph` ou objets imbriqués). Le contenu est
 * seulement lu comme du JSON : rien n'est exécuté ni interprété.
 */
export function findJsonLdRecipe(html: string): JsonObject | null {
  const budget = { nodes: MAX_NODES };
  for (const block of extractJsonLdBlocks(html)) {
    const parsed = parseBlock(block);
    if (parsed === undefined) continue;
    const found = searchRecipe(parsed, 0, budget);
    if (found) return found;
  }
  return null;
}
