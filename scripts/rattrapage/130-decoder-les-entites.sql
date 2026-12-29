-- ============================================================================
-- 130-decoder-les-entites.sql   (ticket #130)
--
-- Remplace « &amp; », « &lt; » et « &gt; » par « & », « < » et « > » dans :
--   recipes.title, recipes.description, recipe_steps.instruction, ingredients.name.
-- Les valeurs doublement encodées (« &amp;amp; ») sont décodées en répétant jusqu'à
-- stabilité (une passe retire un niveau d'encodage).
--
-- Usage (voir docs/SAUVEGARDES.md pour la connexion) :
--   psql "$URL" -v mode=simulation -f 130-decoder-les-entites.sql     (défaut : ROLLBACK)
--   psql "$URL" -v mode=reel       -f 130-decoder-les-entites.sql     (COMMIT)
--   option : -v verbeux=1  affiche aussi des exemples de texte (copie locale seulement)
--
-- Une seule transaction. Idempotent : une fois les entités décodées, le script ne trouve
-- plus aucune ligne. La colonne updated_at des recettes n'est PAS modifiée (correction de
-- données, pas une modification faite par l'utilisateur).
--
-- Cas particulier : si le décodage d'un nom d'ingrédient donnerait le même nom qu'un autre
-- ingrédient du même utilisateur (« Truc &amp; machin » et « Truc & machin »), la ligne n'est
-- PAS modifiée : c'est un doublon à fusionner par 83-fusion-des-doublons.sql, qui compare
-- les noms décodés. Relancer ce script ensuite.
-- ============================================================================
\ir 00-commun.sql

\echo '=== #130 : entités HTML dans le texte enregistré'

-- Lignes concernées (texte conservé dans la table temporaire, jamais affiché sans -v verbeux=1).
CREATE TEMP TABLE cible_130 ON COMMIT DROP AS
SELECT 'recipes.title'::text AS champ, id, NULL::text AS user_id, title AS avant,
       pg_temp.decode_tout(title) AS apres, pg_temp.decode_passes(title) AS passes
  FROM public.recipes WHERE title ~ '&(amp|lt|gt);'
UNION ALL
SELECT 'recipes.description', id, NULL, description,
       pg_temp.decode_tout(description), pg_temp.decode_passes(description)
  FROM public.recipes WHERE description ~ '&(amp|lt|gt);'
UNION ALL
SELECT 'recipe_steps.instruction', id, NULL, instruction,
       pg_temp.decode_tout(instruction), pg_temp.decode_passes(instruction)
  FROM public.recipe_steps WHERE instruction ~ '&(amp|lt|gt);'
UNION ALL
SELECT 'ingredients.name', id, user_id, name,
       pg_temp.decode_tout(name), pg_temp.decode_passes(name)
  FROM public.ingredients WHERE name ~ '&(amp|lt|gt);';

-- Ingrédients dont le nom décodé entrerait en conflit avec un autre nom du même utilisateur
-- (existant, ou produit par un autre décodage) : laissés à la fusion.
CREATE TEMP TABLE exclus_130 ON COMMIT DROP AS
SELECT c.id
  FROM cible_130 c
 WHERE c.champ = 'ingredients.name'
   AND ( EXISTS (SELECT 1 FROM public.ingredients o
                  WHERE o.user_id = c.user_id AND o.id <> c.id AND o.name = c.apres)
      OR EXISTS (SELECT 1 FROM cible_130 d
                  WHERE d.champ = 'ingredients.name' AND d.user_id = c.user_id
                    AND d.id <> c.id AND d.apres = c.apres) );

\echo '--- Avant : lignes à corriger par champ'
SELECT f.champ,
       count(c.id) AS lignes,
       count(c.id) FILTER (WHERE c.passes >= 2) AS doublement_encodees,
       coalesce(max(c.passes), 0) AS passes_max,
       count(c.id) FILTER (WHERE c.id IN (SELECT id FROM exclus_130)) AS laissees_a_la_fusion
  FROM (VALUES ('recipes.title'), ('recipes.description'), ('recipe_steps.instruction'), ('ingredients.name')) AS f(champ)
  LEFT JOIN cible_130 c ON c.champ = f.champ
 GROUP BY f.champ ORDER BY f.champ;
SELECT count(*) AS total_lignes_a_corriger FROM cible_130;

\echo '--- Identifiants des ingrédients laissés à la fusion (conflit de nom)'
SELECT id FROM exclus_130 ORDER BY id;

\if :est_verbeux
  \echo '--- VERBEUX : exemples (texte de l''utilisateur)'
  SELECT champ, id, left(avant, 80) AS avant, left(apres, 80) AS apres FROM cible_130 ORDER BY champ, id LIMIT 30;
\endif

-- Application ----------------------------------------------------------------
\echo '--- Application : lignes réellement modifiées'
WITH t AS (
  UPDATE public.recipes r SET title = c.apres
    FROM cible_130 c WHERE c.champ = 'recipes.title' AND c.id = r.id RETURNING 1),
d AS (
  UPDATE public.recipes r SET description = c.apres
    FROM cible_130 c WHERE c.champ = 'recipes.description' AND c.id = r.id RETURNING 1),
s AS (
  UPDATE public.recipe_steps x SET instruction = c.apres
    FROM cible_130 c WHERE c.champ = 'recipe_steps.instruction' AND c.id = x.id RETURNING 1),
i AS (
  UPDATE public.ingredients g SET name = c.apres
    FROM cible_130 c
   WHERE c.champ = 'ingredients.name' AND c.id = g.id AND c.id NOT IN (SELECT id FROM exclus_130)
   RETURNING 1)
SELECT (SELECT count(*) FROM t) AS titres,
       (SELECT count(*) FROM d) AS descriptions,
       (SELECT count(*) FROM s) AS instructions,
       (SELECT count(*) FROM i) AS noms_ingredients;

\echo '--- Après : entités restantes par champ (attendu 0, hors ingrédients laissés à la fusion)'
SELECT 'recipes.title' AS champ, count(*) AS restantes FROM public.recipes WHERE title ~ '&(amp|lt|gt);'
UNION ALL SELECT 'recipes.description', count(*) FROM public.recipes WHERE description ~ '&(amp|lt|gt);'
UNION ALL SELECT 'recipe_steps.instruction', count(*) FROM public.recipe_steps WHERE instruction ~ '&(amp|lt|gt);'
UNION ALL SELECT 'ingredients.name', count(*) FROM public.ingredients WHERE name ~ '&(amp|lt|gt);';

\ir 99-fin.sql
