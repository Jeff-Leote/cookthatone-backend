-- ============================================================================
-- 83-convertir-unite-ingredient.sql   (ticket #83, avant la fusion d'une paire)
--
-- Convertit, pour UN ingrédient, toutes les lignes saisies dans une unité (« de ») vers une
-- autre unité (« vers ») au moyen d'un facteur choisi par le propriétaire des données :
--   nouvelle quantité = ancienne quantité x facteur.
-- Tables touchées : recipe_ingredients, stock, calendar_entry_consumptions et shopping_items
-- (quantity_needed, quantity_in_stock, purchased_quantity). Aucune ligne n'est supprimée ni
-- ajoutée, aucun ingrédient n'est modifié : seules la quantité et l'unité changent.
--
-- Sert quand une équivalence existe dans la vie réelle mais pas dans l'application
-- (par exemple 1 pièce de crème liquide = 20 cl), pour rendre les lignes compatibles avec
-- l'ingrédient qui survivra à la fusion. L'équivalence n'est jamais devinée : elle est
-- passée en paramètre.
--
-- Usage (les quatre variables sont obligatoires) :
--   psql "$URL" -v mode=simulation -v ingredient=<id> -v de=PIECE -v vers=CL -v facteur=20 \
--        -f 83-convertir-unite-ingredient.sql
--   (-v mode=reel pour valider)
--
-- À lancer AVANT 83-fusion-des-doublons.sql. Une seule transaction. Idempotent : une fois les
-- lignes converties, plus aucune ligne n'est dans l'unité « de » et le script ne change rien.
-- Sortie : comptes seulement (aucun texte d'utilisateur).
-- ============================================================================
\ir 00-commun.sql

\echo '=== #83 : conversion d''unité pour un ingrédient'

\if :{?ingredient}
\else
  SELECT pg_temp.arret('PARAMÈTRE MANQUANT : -v ingredient=<id de l''ingrédient>.');
\endif
\if :{?de}
\else
  SELECT pg_temp.arret('PARAMÈTRE MANQUANT : -v de=<unité d''origine>.');
\endif
\if :{?vers}
\else
  SELECT pg_temp.arret('PARAMÈTRE MANQUANT : -v vers=<unité cible>.');
\endif
\if :{?facteur}
\else
  SELECT pg_temp.arret('PARAMÈTRE MANQUANT : -v facteur=<nombre strictement positif>.');
\endif

CREATE TEMP TABLE param ON COMMIT DROP AS
SELECT :'ingredient'::text AS ingredient_id, :'de'::"Unit" AS de, :'vers'::"Unit" AS vers,
       :'facteur'::numeric AS facteur;

DO $$
DECLARE
  p param%ROWTYPE;
BEGIN
  SELECT * INTO p FROM param;
  IF p.facteur IS NULL OR p.facteur <= 0 THEN
    RAISE EXCEPTION 'PARAMÈTRE : le facteur doit être un nombre strictement positif.';
  END IF;
  IF p.de = p.vers THEN
    RAISE EXCEPTION 'PARAMÈTRE : les unités d''origine et cible sont identiques.';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.ingredients WHERE id = p.ingredient_id) THEN
    RAISE EXCEPTION 'PARAMÈTRE : cet ingrédient n''existe pas.';
  END IF;
END $$;

\echo '--- Avant : lignes de cet ingrédient dans l''unité d''origine, par table'
CREATE TEMP TABLE a_convertir ON COMMIT DROP AS
SELECT 'recipe_ingredients'::text AS tbl, t.id FROM public.recipe_ingredients t, param p
 WHERE t.ingredient_id = p.ingredient_id AND t.unit = p.de
UNION ALL SELECT 'stock', t.id FROM public.stock t, param p
 WHERE t.ingredient_id = p.ingredient_id AND t.unit = p.de
UNION ALL SELECT 'calendar_entry_consumptions', t.id FROM public.calendar_entry_consumptions t, param p
 WHERE t.ingredient_id = p.ingredient_id AND t.unit = p.de
UNION ALL SELECT 'shopping_items', t.id FROM public.shopping_items t, param p
 WHERE t.ingredient_id = p.ingredient_id AND t.unit = p.de;

SELECT v.tbl, count(a.id) AS lignes
  FROM (VALUES ('recipe_ingredients'), ('stock'), ('calendar_entry_consumptions'), ('shopping_items')) AS v(tbl)
  LEFT JOIN a_convertir a ON a.tbl = v.tbl
 GROUP BY v.tbl ORDER BY v.tbl;

-- Application ----------------------------------------------------------------
\echo '--- Application : lignes réellement converties'
WITH r AS (
  UPDATE public.recipe_ingredients t
     SET quantity = round(t.quantity::numeric * p.facteur, 3)::float8, unit = p.vers
    FROM param p, a_convertir a
   WHERE a.tbl = 'recipe_ingredients' AND a.id = t.id RETURNING 1),
s AS (
  UPDATE public.stock t
     SET quantity = round(t.quantity::numeric * p.facteur, 3)::float8, unit = p.vers, updated_at = now()
    FROM param p, a_convertir a
   WHERE a.tbl = 'stock' AND a.id = t.id RETURNING 1),
c AS (
  UPDATE public.calendar_entry_consumptions t
     SET quantity = round(t.quantity::numeric * p.facteur, 3)::float8, unit = p.vers
    FROM param p, a_convertir a
   WHERE a.tbl = 'calendar_entry_consumptions' AND a.id = t.id RETURNING 1),
l AS (
  UPDATE public.shopping_items t
     SET quantity_needed = round(t.quantity_needed::numeric * p.facteur, 3)::float8,
         quantity_in_stock = round(t.quantity_in_stock::numeric * p.facteur, 3)::float8,
         purchased_quantity = round(t.purchased_quantity::numeric * p.facteur, 3)::float8,
         unit = p.vers
    FROM param p, a_convertir a
   WHERE a.tbl = 'shopping_items' AND a.id = t.id RETURNING 1)
SELECT (SELECT count(*) FROM r) AS recettes, (SELECT count(*) FROM s) AS stock,
       (SELECT count(*) FROM c) AS repas_consommes, (SELECT count(*) FROM l) AS courses;

\echo '--- Après : lignes restant dans l''unité d''origine (attendu 0)'
SELECT (SELECT count(*) FROM public.recipe_ingredients t, param p WHERE t.ingredient_id = p.ingredient_id AND t.unit = p.de)
     + (SELECT count(*) FROM public.stock t, param p WHERE t.ingredient_id = p.ingredient_id AND t.unit = p.de)
     + (SELECT count(*) FROM public.calendar_entry_consumptions t, param p WHERE t.ingredient_id = p.ingredient_id AND t.unit = p.de)
     + (SELECT count(*) FROM public.shopping_items t, param p WHERE t.ingredient_id = p.ingredient_id AND t.unit = p.de)
       AS restantes;

\ir 99-fin.sql
