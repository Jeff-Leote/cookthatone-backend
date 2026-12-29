-- ============================================================================
-- 83-majuscules-et-espaces.sql   (ticket #83, volet casse)
--
-- Applique à recipes.title et ingredients.name la règle de l'application
-- (capitalizeFirst, src/common/capitalize.ts) : espaces de début et de fin retirés,
-- espaces multiples réduits à un seul, première lettre (premier point de code) en
-- majuscule, reste du texte inchangé. Quand la majuscule s'écrirait en plusieurs lettres
-- (« ß », « ﬁ »), le texte n'est pas modifié. Une valeur vide après nettoyage n'est pas touchée.
--
-- Usage :
--   psql "$URL" -v mode=simulation -f 83-majuscules-et-espaces.sql     (défaut : ROLLBACK)
--   psql "$URL" -v mode=reel       -f 83-majuscules-et-espaces.sql     (COMMIT)
--   option : -v verbeux=1  affiche aussi des exemples de texte (copie locale seulement)
--
-- À lancer APRÈS 130-decoder-les-entites.sql. Une seule transaction. Idempotent : une
-- valeur déjà conforme n'est plus sélectionnée.
--
-- Cas particulier : si la correction d'un nom d'ingrédient donnerait le même nom qu'un
-- autre ingrédient du même utilisateur (« exemple » et « Exemple »), la ligne n'est PAS
-- modifiée : c'est un doublon à fusionner par 83-fusion-des-doublons.sql, qui fixe aussi
-- le nom final. Relancer ce script ensuite.
-- ============================================================================
\ir 00-commun.sql

\echo '=== #83 : majuscule initiale et espaces'

CREATE TEMP TABLE cible_83 ON COMMIT DROP AS
SELECT 'recipes.title'::text AS champ, id, NULL::text AS user_id, title AS avant,
       pg_temp.majuscule_initiale(title) AS apres
  FROM public.recipes
UNION ALL
SELECT 'ingredients.name', id, user_id, name, pg_temp.majuscule_initiale(name)
  FROM public.ingredients;

-- On ne garde que les lignes qui changent, et jamais un résultat vide.
DELETE FROM cible_83 WHERE apres IS NOT DISTINCT FROM avant OR apres = '';

-- Conflits de nom (même utilisateur) : existant, ou produit par une autre correction.
CREATE TEMP TABLE exclus_83 ON COMMIT DROP AS
SELECT c.id
  FROM cible_83 c
 WHERE c.champ = 'ingredients.name'
   AND ( EXISTS (SELECT 1 FROM public.ingredients o
                  WHERE o.user_id = c.user_id AND o.id <> c.id AND o.name = c.apres)
      OR EXISTS (SELECT 1 FROM cible_83 d
                  WHERE d.champ = 'ingredients.name' AND d.user_id = c.user_id
                    AND d.id <> c.id AND d.apres = c.apres) );

\echo '--- Avant : valeurs à corriger par champ (majuscule seule, espaces seuls, les deux)'
SELECT f.champ,
       count(c.id) AS lignes,
       count(c.id) FILTER (WHERE pg_temp.espaces_normalises(c.avant) = c.avant) AS majuscule_seule,
       count(c.id) FILTER (WHERE pg_temp.espaces_normalises(c.avant) <> c.avant
                             AND pg_temp.espaces_normalises(c.avant) = c.apres) AS espaces_seuls,
       count(c.id) FILTER (WHERE pg_temp.espaces_normalises(c.avant) <> c.avant
                             AND pg_temp.espaces_normalises(c.avant) <> c.apres) AS les_deux,
       count(c.id) FILTER (WHERE c.id IN (SELECT id FROM exclus_83)) AS laissees_a_la_fusion
  FROM (VALUES ('recipes.title'), ('ingredients.name')) AS f(champ)
  LEFT JOIN cible_83 c ON c.champ = f.champ
 GROUP BY f.champ ORDER BY f.champ;

\echo '--- Identifiants des ingrédients laissés à la fusion (conflit de nom)'
SELECT id FROM exclus_83 ORDER BY id;

\if :est_verbeux
  \echo '--- VERBEUX : exemples (texte de l''utilisateur)'
  SELECT champ, id, left(avant, 80) AS avant, left(apres, 80) AS apres FROM cible_83 ORDER BY champ, avant LIMIT 60;
\endif

-- Application ----------------------------------------------------------------
\echo '--- Application : lignes réellement modifiées'
WITH t AS (
  UPDATE public.recipes r SET title = c.apres
    FROM cible_83 c WHERE c.champ = 'recipes.title' AND c.id = r.id RETURNING 1),
i AS (
  UPDATE public.ingredients g SET name = c.apres
    FROM cible_83 c
   WHERE c.champ = 'ingredients.name' AND c.id = g.id AND c.id NOT IN (SELECT id FROM exclus_83)
   RETURNING 1)
SELECT (SELECT count(*) FROM t) AS titres_modifies, (SELECT count(*) FROM i) AS noms_modifies;

\echo '--- Après : valeurs qui ne respecteraient pas encore la règle (attendu 0, hors laissées à la fusion)'
SELECT 'recipes.title' AS champ, count(*) AS non_conformes
  FROM public.recipes WHERE pg_temp.majuscule_initiale(title) IS DISTINCT FROM title AND pg_temp.majuscule_initiale(title) <> ''
UNION ALL
SELECT 'ingredients.name', count(*)
  FROM public.ingredients WHERE pg_temp.majuscule_initiale(name) IS DISTINCT FROM name AND pg_temp.majuscule_initiale(name) <> '';

\ir 99-fin.sql
