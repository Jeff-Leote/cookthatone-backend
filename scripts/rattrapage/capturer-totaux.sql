-- ============================================================================
-- capturer-totaux.sql : photographie des quantités AVANT le rattrapage (lecture seule).
--
-- Écrit sur la sortie standard un CSV de totaux par recette, stock, repas et liste de
-- courses, par famille d'unités (masse en g, volume en ml, pièces, pincées), plus les
-- effectifs de lignes. verifier.sql le relit pour prouver que la fusion a conservé les
-- quantités. Aucun texte d'utilisateur : seulement des identifiants et des nombres.
--
-- Usage (le fichier CSV est à garder hors du dépôt) :
--   psql "$URL" -f capturer-totaux.sql > totaux-avant.csv
-- À prendre juste avant l'exécution du rattrapage, sur la même base.
-- ============================================================================
\set sans_verrou 1
\set silencieux 1
\ir 00-commun.sql
\pset format csv
\pset tuples_only on

SELECT tbl, conteneur, famille, mesure, total FROM pg_temp.totaux()
UNION ALL SELECT 'effectif', 'ingredients', '-', 'lignes', count(*) FROM public.ingredients
UNION ALL SELECT 'effectif', 'recipe_ingredients', '-', 'lignes', count(*) FROM public.recipe_ingredients
UNION ALL SELECT 'effectif', 'stock', '-', 'lignes', count(*) FROM public.stock
UNION ALL SELECT 'effectif', 'shopping_items', '-', 'lignes', count(*) FROM public.shopping_items
UNION ALL SELECT 'effectif', 'calendar_entry_consumptions', '-', 'lignes', count(*) FROM public.calendar_entry_consumptions
ORDER BY 1, 2, 3, 4;

\pset format aligned
ROLLBACK;
