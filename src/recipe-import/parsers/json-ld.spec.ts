import { extractJsonLdBlocks, findJsonLdRecipe } from './json-ld';

const block = (json: string, attributes = 'type="application/ld+json"') =>
  `<script ${attributes}>${json}</script>`;

describe('extractJsonLdBlocks', () => {
  it('repère les blocs sans tenir compte de la casse, des guillemets ni des attributs', () => {
    const html = [
      `<script type="application/ld+json">{"a":1}</script>`,
      `<SCRIPT TYPE='Application/LD+JSON'>{"b":2}</SCRIPT>`,
      `<script id="x" data-y="z" type=application/ld+json class="c">{"c":3}</script >`,
      `<script type="application/ld+json; charset=utf-8">{"d":4}</script>`,
    ].join('\n');
    expect(extractJsonLdBlocks(html)).toEqual([
      '{"a":1}',
      '{"b":2}',
      '{"c":3}',
      '{"d":4}',
    ]);
  });

  it('ignore les autres scripts et les attributs qui ne sont pas « type »', () => {
    const html = [
      `<script>var a = {"@type":"Recipe"};</script>`,
      `<script type="text/javascript">x</script>`,
      `<script type="application/json">{}</script>`,
      `<script data-type="application/ld+json">{}</script>`,
      `<script src="a.js"></script>`,
    ].join('');
    expect(extractJsonLdBlocks(html)).toEqual([]);
  });

  it('tolère un « > » dans un attribut entre guillemets', () => {
    const html = `<script data-x="a>b" type="application/ld+json">{"ok":true}</script>`;
    expect(extractJsonLdBlocks(html)).toEqual(['{"ok":true}']);
  });

  it('s’arrête proprement sur un script jamais fermé', () => {
    expect(extractJsonLdBlocks('<script type="application/ld+json">{')).toEqual(
      [],
    );
    expect(extractJsonLdBlocks('<script type="application/ld+json')).toEqual(
      [],
    );
  });

  it('reste rapide sur de nombreuses balises ouvrantes sans fermeture', () => {
    const start = Date.now();
    extractJsonLdBlocks('<script '.repeat(200000));
    extractJsonLdBlocks('<script a="'.repeat(100000));
    expect(Date.now() - start).toBeLessThan(2000);
  });

  it('borne le nombre de blocs lus', () => {
    const html = block('{}').repeat(100);
    expect(extractJsonLdBlocks(html).length).toBeLessThanOrEqual(30);
  });
});

describe('findJsonLdRecipe', () => {
  it('trouve un objet Recipe simple', () => {
    const html = block(
      '{"@context":"https://schema.org","@type":"Recipe","name":"A"}',
    );
    expect(findJsonLdRecipe(html)).toMatchObject({ name: 'A' });
  });

  it('trouve une recette dans un tableau', () => {
    const html = block('[{"@type":"WebSite"},{"@type":"Recipe","name":"B"}]');
    expect(findJsonLdRecipe(html)).toMatchObject({ name: 'B' });
  });

  it('trouve une recette dans un @graph', () => {
    const html = block(
      '{"@graph":[{"@type":"WebSite"},{"@type":"Article"},{"@type":"Recipe","name":"C"}]}',
    );
    expect(findJsonLdRecipe(html)).toMatchObject({ name: 'C' });
  });

  it('trouve une recette imbriquée dans un autre objet', () => {
    const html = block(
      '{"@type":"WebPage","mainEntity":{"@type":"Recipe","name":"D"}}',
    );
    expect(findJsonLdRecipe(html)).toMatchObject({ name: 'D' });
  });

  it('accepte @type en tableau et sous forme d’URL ou préfixée', () => {
    expect(
      findJsonLdRecipe(block('{"@type":["Recipe","NewsArticle"],"name":"E"}')),
    ).toMatchObject({ name: 'E' });
    expect(
      findJsonLdRecipe(
        block('{"@type":"https://schema.org/Recipe","name":"F"}'),
      ),
    ).toMatchObject({ name: 'F' });
    expect(
      findJsonLdRecipe(block('{"@type":"schema:Recipe","name":"G"}')),
    ).toMatchObject({ name: 'G' });
  });

  it('prend la première recette trouvée', () => {
    const html =
      block('{"@type":"Recipe","name":"première"}') +
      block('{"@type":"Recipe","name":"seconde"}');
    expect(findJsonLdRecipe(html)).toMatchObject({ name: 'première' });
  });

  it('passe un bloc invalide et lit le suivant', () => {
    const html =
      block('{ "@type": "Recipe", }') + block('{"@type":"Recipe","name":"H"}');
    expect(findJsonLdRecipe(html)).toMatchObject({ name: 'H' });
  });

  it('lit un bloc précédé d’un BOM ou enveloppé de CDATA', () => {
    expect(
      findJsonLdRecipe(block('﻿{"@type":"Recipe","name":"I"}')),
    ).toMatchObject({ name: 'I' });
    expect(
      findJsonLdRecipe(block('<![CDATA[{"@type":"Recipe","name":"J"}]]>')),
    ).toMatchObject({ name: 'J' });
  });

  it.each([
    ['page sans script', '<html><body>texte</body></html>'],
    ['type différent', block('{"@type":"Article","name":"x"}')],
    ['JSON invalide', block('pas du json')],
    ['JSON nul', block('null')],
    ['type non textuel', block('{"@type":42}')],
    ['recette dans un script ordinaire', '<script>{"@type":"Recipe"}</script>'],
    ['chaîne vide', ''],
  ])('renvoie null : %s', (_label, html) => {
    expect(findJsonLdRecipe(html)).toBeNull();
  });

  it('ne plante pas sur une imbrication très profonde', () => {
    const deep = `${'['.repeat(5000)}${']'.repeat(5000)}`;
    expect(() => findJsonLdRecipe(block(deep))).not.toThrow();
    expect(findJsonLdRecipe(block(deep))).toBeNull();
  });

  it('ne se laisse pas influencer par une clé __proto__', () => {
    const html = block('{"__proto__":{"@type":"Recipe"},"@type":"Article"}');
    expect(findJsonLdRecipe(html)).toMatchObject({ '@type': 'Recipe' });
    expect(({} as { '@type'?: string })['@type']).toBeUndefined();
  });
});
