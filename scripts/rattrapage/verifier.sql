-- ============================================================================
-- verifier.sql : invariants après le rattrapage (LECTURE SEULE).
--
-- Vérifie :
--   1. zéro doublon de lower(name) par utilisateur (l'index unique de B#82 est applicable) ;
--   2. zéro doublon au sens du rapprochement de l'application (casse, accents, pluriel) ;
--   3. zéro référence entre utilisateurs différents, zéro ligne orpheline ;
--   4. aucune entité « &amp; », « &lt; », « &gt; » dans les quatre champs de #130 ;
--   5. chaque titre de recette et chaque nom d'ingrédient est déjà conforme à la règle
--      de majuscule et d'espaces (capitalizeFirst) ;
--   6. SI un fichier de référence est fourni : les quantités par recette, stock, repas et
--      liste (par famille d'unités) sont celles d'avant, et les effectifs de lignes n'ont
--      pas augmenté.
--
-- Usage :
--   psql "$URL" -f verifier.sql
--   psql "$URL" -v reference=1 -f verifier.sql < totaux-avant.csv     (avec la photographie
--       produite par capturer-totaux.sql avant le rattrapage)
--   option : -v ecarts_attendus=N  (défaut 0) : nombre d'écarts de quantités attendus, que
--       83-fusion-des-doublons.sql affiche quand des décisions « ligne » suppriment des lignes.
-- Se termine par une erreur (code de sortie non nul) si un invariant échoue.
-- Sortie : comptes et identifiants seulement.
-- ============================================================================
\set sans_verrou 1
\ir 00-commun.sql

CREATE TEMP TABLE resultats (ordre int, controle text, valeur bigint, attendu text, ok boolean) ON COMMIT DROP;

INSERT INTO resultats SELECT 1, 'doublons de lower(name) par utilisateur', count(*), '0', count(*) = 0
  FROM (SELECT 1 FROM public.ingredients GROUP BY user_id, lower(name) HAVING count(*) > 1) x;

INSERT INTO resultats SELECT 2, 'doublons au sens du rapprochement de l''application', count(*), '0', count(*) = 0
  FROM (SELECT 1 FROM public.ingredients GROUP BY user_id, pg_temp.cle_ingredient(name)
         HAVING pg_temp.cle_ingredient(name) <> '' AND count(*) > 1) x;

INSERT INTO resultats SELECT 3, 'références vers l''ingrédient d''un autre utilisateur', sum(n), '0', sum(n) = 0 FROM (
  SELECT count(*) AS n FROM public.recipe_ingredients r
    JOIN public.recipes c ON c.id = r.recipe_id JOIN public.ingredients i ON i.id = r.ingredient_id WHERE i.user_id <> c.user_id
  UNION ALL SELECT count(*) FROM public.stock s JOIN public.ingredients i ON i.id = s.ingredient_id WHERE i.user_id <> s.user_id
  UNION ALL SELECT count(*) FROM public.shopping_items s
    JOIN public.shopping_lists l ON l.id = s.list_id JOIN public.ingredients i ON i.id = s.ingredient_id WHERE i.user_id <> l.user_id
  UNION ALL SELECT count(*) FROM public.calendar_entry_consumptions s
    JOIN public.calendar_entries e ON e.id = s.calendar_entry_id JOIN public.ingredients i ON i.id = s.ingredient_id WHERE i.user_id <> e.user_id
) x;

INSERT INTO resultats SELECT 4, 'lignes orphelines (ingrédient absent)', sum(n), '0', sum(n) = 0 FROM (
  SELECT count(*) AS n FROM public.recipe_ingredients r WHERE NOT EXISTS (SELECT 1 FROM public.ingredients i WHERE i.id = r.ingredient_id)
  UNION ALL SELECT count(*) FROM public.stock r WHERE NOT EXISTS (SELECT 1 FROM public.ingredients i WHERE i.id = r.ingredient_id)
  UNION ALL SELECT count(*) FROM public.shopping_items r WHERE NOT EXISTS (SELECT 1 FROM public.ingredients i WHERE i.id = r.ingredient_id)
  UNION ALL SELECT count(*) FROM public.calendar_entry_consumptions r WHERE NOT EXISTS (SELECT 1 FROM public.ingredients i WHERE i.id = r.ingredient_id)
) x;

INSERT INTO resultats SELECT 5, 'entités restantes dans recipes.title', count(*), '0', count(*) = 0
  FROM public.recipes WHERE title ~ '&(amp|lt|gt);';
INSERT INTO resultats SELECT 6, 'entités restantes dans recipes.description', count(*), '0', count(*) = 0
  FROM public.recipes WHERE description ~ '&(amp|lt|gt);';
INSERT INTO resultats SELECT 7, 'entités restantes dans recipe_steps.instruction', count(*), '0', count(*) = 0
  FROM public.recipe_steps WHERE instruction ~ '&(amp|lt|gt);';
INSERT INTO resultats SELECT 8, 'entités restantes dans ingredients.name', count(*), '0', count(*) = 0
  FROM public.ingredients WHERE name ~ '&(amp|lt|gt);';

INSERT INTO resultats SELECT 9, 'titres de recette non conformes à la règle de majuscule et d''espaces', count(*), '0', count(*) = 0
  FROM public.recipes WHERE pg_temp.majuscule_initiale(title) IS DISTINCT FROM title AND pg_temp.majuscule_initiale(title) <> '';
INSERT INTO resultats SELECT 10, 'noms d''ingrédient non conformes à la règle de majuscule et d''espaces', count(*), '0', count(*) = 0
  FROM public.ingredients WHERE pg_temp.majuscule_initiale(name) IS DISTINCT FROM name AND pg_temp.majuscule_initiale(name) <> '';

-- Photographie d'avant (facultative).
CREATE TEMP TABLE reference (tbl text, conteneur text, famille text, mesure text, total float8) ON COMMIT DROP;
\if :{?ecarts_attendus}
\else
  \set ecarts_attendus 0
\endif
\if :{?reference}
  \copy reference FROM pstdin WITH (FORMAT csv)
  INSERT INTO resultats
  SELECT 11, 'quantités différentes de la photographie d''avant (conteneur x famille x mesure)', count(*),
         :'ecarts_attendus' || ' (écarts expliqués par des lignes supprimées sur décision explicite)',
         count(*) = (:'ecarts_attendus')::bigint
    FROM (
      SELECT 1
        FROM (SELECT * FROM reference WHERE tbl <> 'effectif') r
        FULL JOIN pg_temp.totaux() c
          ON c.tbl = r.tbl AND c.conteneur = r.conteneur AND c.famille = r.famille AND c.mesure = r.mesure
       WHERE abs(coalesce(r.total, 0) - coalesce(c.total, 0)) > 0.5) x;
  INSERT INTO resultats
  SELECT 12, 'tables dont le nombre de lignes a AUGMENTÉ depuis la photographie', count(*), '0', count(*) = 0
    FROM reference r
    JOIN (SELECT 'ingredients' AS c, count(*) AS n FROM public.ingredients
          UNION ALL SELECT 'recipe_ingredients', count(*) FROM public.recipe_ingredients
          UNION ALL SELECT 'stock', count(*) FROM public.stock
          UNION ALL SELECT 'shopping_items', count(*) FROM public.shopping_items
          UNION ALL SELECT 'calendar_entry_consumptions', count(*) FROM public.calendar_entry_consumptions) t
      ON t.c = r.conteneur
   WHERE r.tbl = 'effectif' AND t.n > r.total;
\endif

\echo '=== Invariants du rattrapage'
SELECT controle, valeur, attendu, CASE WHEN ok THEN 'OK' ELSE 'ECHEC' END AS statut FROM resultats ORDER BY ordre;

\if :{?reference}
  \echo '--- Effectifs de lignes : avant (photographie) et maintenant'
  SELECT r.conteneur AS table_, r.total::bigint AS avant, t.n AS maintenant, r.total::bigint - t.n AS en_moins
    FROM reference r
    JOIN (SELECT 'ingredients' AS c, count(*) AS n FROM public.ingredients
          UNION ALL SELECT 'recipe_ingredients', count(*) FROM public.recipe_ingredients
          UNION ALL SELECT 'stock', count(*) FROM public.stock
          UNION ALL SELECT 'shopping_items', count(*) FROM public.shopping_items
          UNION ALL SELECT 'calendar_entry_consumptions', count(*) FROM public.calendar_entry_consumptions) t
      ON t.c = r.conteneur
   WHERE r.tbl = 'effectif' ORDER BY 1;
  \echo '--- Totaux différents de la photographie : nombre par table, famille d''unités et mesure (à rapprocher des conversions et suppressions décidées)'
  SELECT coalesce(r.tbl, c.tbl) AS table_, coalesce(r.famille, c.famille) AS famille,
         coalesce(r.mesure, c.mesure) AS mesure, count(*) AS totaux_differents
    FROM (SELECT * FROM reference WHERE tbl <> 'effectif') r
    FULL JOIN pg_temp.totaux() c
      ON c.tbl = r.tbl AND c.conteneur = r.conteneur AND c.famille = r.famille AND c.mesure = r.mesure
   WHERE abs(coalesce(r.total, 0) - coalesce(c.total, 0)) > 0.5
   GROUP BY 1, 2, 3 ORDER BY 1, 2, 3;
\else
  \echo '(pas de photographie d''avant fournie : conservation des quantités non vérifiée ici ; 83-fusion-des-doublons.sql l''a contrôlée dans sa transaction)'
\endif

\echo '--- Pour information (non bloquant) : lignes de stock à quantité 0 (ticket #79), ingrédients sans aucune référence'
SELECT (SELECT count(*) FROM public.stock WHERE quantity = 0) AS stock_a_zero,
       (SELECT count(*) FROM public.ingredients i
         WHERE NOT EXISTS (SELECT 1 FROM public.recipe_ingredients WHERE ingredient_id = i.id)
           AND NOT EXISTS (SELECT 1 FROM public.stock WHERE ingredient_id = i.id)
           AND NOT EXISTS (SELECT 1 FROM public.shopping_items WHERE ingredient_id = i.id)
           AND NOT EXISTS (SELECT 1 FROM public.calendar_entry_consumptions WHERE ingredient_id = i.id)) AS ingredients_sans_reference;

SELECT count(*) FILTER (WHERE NOT ok) > 0 AS echec FROM resultats \gset
\if :echec
  \echo '>>> VERIFICATION ECHOUEE : voir les lignes ECHEC ci-dessus.'
  SELECT pg_temp.arret('Vérification échouée : au moins un invariant est en échec (voir ci-dessus).');
\else
  \echo '>>> VERIFICATION REUSSIE : tous les invariants sont respectes.'
\endif
ROLLBACK;
