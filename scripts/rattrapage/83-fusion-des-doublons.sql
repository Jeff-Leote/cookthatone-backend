-- ============================================================================
-- 83-fusion-des-doublons.sql   (ticket #83, volet doublons)
--
-- Fusionne les ingrédients d'un même utilisateur qui désignent la même chose, selon la
-- règle PROPOSÉE (à valider par Jeff, voir le plan de rattrapage) :
--
--   Groupes automatiques : même utilisateur et même clé de rapprochement de l'application
--   (casse, accents, « œ » lu « oe », pluriel simple : normalizeIngredientName). Un groupe
--   automatique contient donc, entre autres, tous les groupes qui feraient échouer l'index
--   unique insensible à la casse (user_id, lower(name)) de B#82.
--
--   Groupes décidés : paires (garder, supprimer) fournies par Jeff (voir « Décisions »).
--
--   Membre gardé d'un groupe automatique : le plus référencé (lignes de recettes, de repas
--   consommés, de stock et de courses), puis celui dont le nom est déjà conforme (décodé,
--   majuscule initiale), puis l'identifiant le plus petit (arbitraire, l'ingrédient n'a pas
--   de date de création). Nom final : nom du membre gardé, décodé (#130) puis mis en
--   majuscule initiale (#82). Unité par défaut : celle du membre gardé. Équivalence
--   (poids d'une cuillère à soupe) : celle du membre gardé, sinon la première renseignée
--   parmi les autres.
--
--   Lignes qui se retrouvent en double après fusion (même recette, même repas, même stock
--   ou même liste référençant plusieurs membres du groupe), une seule ligne est conservée :
--     - même unité : les quantités sont ADDITIONNÉES ;
--     - unités différentes d'une même famille (g/kg ; ml/cl/l/c. à soupe/c. à café/tasse) :
--       conversion exacte vers l'unité de la ligne du membre gardé, puis addition
--       (arrondi à 3 décimales, comme roundQuantity) ;
--     - familles différentes (g contre pièce, g contre ml...) : DÉCISION HUMAINE requise.
--   Pour les listes de courses, les trois quantités (nécessaire, en stock, achetée) sont
--   additionnées et la case « cochée » n'est conservée que si les deux lignes l'étaient.
--   Pour le stock, la date de péremption retenue est la plus proche.
--
--   Un groupe automatique dont les unités par défaut sont incompatibles, ou dont les deux
--   équivalences sont renseignées avec des valeurs différentes, demande aussi une décision.
--
-- Décisions (facultatives) : fichier CSV passé sur l'entrée standard de psql, avec
-- -v decisions=1. En-tête et colonnes :
--     type,id1,id2,nom_final
--     fusion,<id à garder>,<id à supprimer>,<nom final facultatif>
--     ligne,<id de la ligne à garder>,,
--   « fusion » : fusionne id2 dans id1 (les unités par défaut peuvent différer : c'est le
--   choix explicite de Jeff). « ligne » : pour un conflit de lignes non fusionnable, garde
--   cette ligne telle quelle (quantité et unité) et supprime l'autre. Refusé si la ligne
--   supprimée est un repas consommé, un achat (quantité achetée > 0) ou une ligne d'une liste
--   de courses validée.
--   Une décision déjà exécutée (id supprimé n'existe plus) est ignorée : le script est
--   idempotent. Le fichier d'identifiants n'a pas à figurer dans le dépôt.
--   Quand une décision « fusion » cite un membre d'un groupe automatique, les décisions
--   REMPLACENT la règle automatique pour ce groupe (c'est ainsi qu'on lève un blocage
--   d'unités par défaut), mais elles doivent couvrir tout le groupe, sinon le script
--   s'arrête (« groupe_decide_incomplet »).
--
-- Règle générale pour les conflits non sommables (décision de Jeff du 16/12/2026) :
--   -v lignes_non_sommables=garder_gardien
--   Quand plusieurs lignes d'une LISTE DE COURSES NON VALIDÉE tombent sur le même ingrédient
--   gardé dans des familles d'unités sans équivalent : la ligne de l'ingrédient conservé est
--   gardée telle quelle, les lignes de la même famille d'unités s'y additionnent, les lignes
--   d'une autre famille sont supprimées (les listes non validées se régénèrent).
--   La règle ne s'applique PAS aux recettes, au stock, aux repas consommés ni aux listes
--   validées : un conflit non sommable y arrête le script et demande une décision « ligne »
--   explicite (supprimer une ligne de recette ou de stock perd de l'information). Sans cette
--   option (défaut : bloquer), tous les conflits non sommables arrêtent le script. Dans tous
--   les cas, la suppression d'une ligne de repas consommé ou d'un achat déjà validé (quantité
--   achetée > 0) est REFUSÉE. Une décision « ligne » explicite l'emporte sur la règle.
--
-- Usage :
--   psql "$URL" -v mode=simulation -f 83-fusion-des-doublons.sql                  (défaut)
--   psql "$URL" -v mode=reel -v decisions=1 -f 83-fusion-des-doublons.sql < decisions.csv
--   option : -v verbeux=1  affiche aussi les noms (copie locale seulement)
--
-- Une seule transaction. Si un cas demande une décision, le mode réel s'arrête SANS rien
-- modifier (le mode simulation liste les cas). Avant le COMMIT, le script vérifie dans la
-- transaction que les quantités sont conservées (par recette, stock, liste et repas, par
-- famille d'unités) et qu'aucun doublon de lower(name) ne reste : sinon il annule tout.
--
-- À lancer APRÈS 130 et 83-majuscules. Les ingrédients laissés de côté par ces deux
-- scripts (conflit de nom) sont traités ici.
-- ============================================================================
\ir 00-commun.sql

\echo '=== #83 : fusion des doublons d''ingrédients'

-- ----------------------------------------------------------------------------
-- 0. Décisions fournies
-- ----------------------------------------------------------------------------
CREATE TEMP TABLE decisions (type text, id1 text, id2 text, nom_final text) ON COMMIT DROP;
\if :{?decisions}
  \copy decisions FROM pstdin WITH (FORMAT csv, HEADER true)
\endif
\if :{?lignes_non_sommables}
\else
  \set lignes_non_sommables bloquer
\endif
SELECT (:'lignes_non_sommables' IN ('bloquer', 'garder_gardien')) AS regle_ok \gset
\if :regle_ok
\else
  SELECT pg_temp.arret('lignes_non_sommables : valeurs permises bloquer (défaut) ou garder_gardien.');
\endif
SELECT count(*) FILTER (WHERE type = 'fusion') AS decisions_fusion,
       count(*) FILTER (WHERE type = 'ligne') AS decisions_ligne,
       count(*) FILTER (WHERE type NOT IN ('fusion', 'ligne')) AS decisions_de_type_inconnu
  FROM decisions;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM decisions WHERE type NOT IN ('fusion', 'ligne')) THEN
    RAISE EXCEPTION 'Décision de type inconnu : le type doit être « fusion » ou « ligne ».';
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- 1. Ingrédients, références et fonction de totaux (avant)
-- ----------------------------------------------------------------------------
CREATE TEMP TABLE membres ON COMMIT DROP AS
SELECT i.id, i.user_id, i.name, i.default_unit, i.grams_per_tablespoon AS g,
       pg_temp.majuscule_initiale(pg_temp.decode_tout(i.name)) AS nom_cible,
       pg_temp.cle_ingredient(i.name) AS cle,
       (SELECT count(*) FROM public.recipe_ingredients x WHERE x.ingredient_id = i.id)
     + (SELECT count(*) FROM public.calendar_entry_consumptions x WHERE x.ingredient_id = i.id)
     + (SELECT count(*) FROM public.stock x WHERE x.ingredient_id = i.id)
     + (SELECT count(*) FROM public.shopping_items x WHERE x.ingredient_id = i.id) AS refs
  FROM public.ingredients i;

CREATE TEMP TABLE totaux_avant ON COMMIT DROP AS SELECT * FROM pg_temp.totaux();
CREATE TEMP TABLE effectifs_avant ON COMMIT DROP AS
SELECT 'ingredients'::text AS tbl, count(*) AS n FROM public.ingredients
UNION ALL SELECT 'recipe_ingredients', count(*) FROM public.recipe_ingredients
UNION ALL SELECT 'stock', count(*) FROM public.stock
UNION ALL SELECT 'shopping_items', count(*) FROM public.shopping_items
UNION ALL SELECT 'calendar_entry_consumptions', count(*) FROM public.calendar_entry_consumptions;

CREATE TEMP TABLE problemes (code text, id1 text, id2 text, detail text) ON COMMIT DROP;

-- ----------------------------------------------------------------------------
-- 2. Plan : qui est fusionné dans qui
-- ----------------------------------------------------------------------------
-- 2.a Décisions valides ; une décision dont l'ingrédient à supprimer n'existe plus est déjà faite.
CREATE TEMP TABLE plan_decide ON COMMIT DROP AS
SELECT d.id2 AS supprimer_id, d.id1 AS garder_id, k.user_id, 'decision'::text AS origine, d.nom_final
  FROM decisions d
  JOIN membres k ON k.id = d.id1
  JOIN membres s ON s.id = d.id2
 WHERE d.type = 'fusion' AND k.user_id = s.user_id AND k.id <> s.id;

INSERT INTO problemes
SELECT 'decision_invalide', d.id1, d.id2, 'ingrédients inconnus, de deux utilisateurs différents ou identiques'
  FROM decisions d
 WHERE d.type = 'fusion'
   AND NOT EXISTS (SELECT 1 FROM plan_decide p WHERE p.garder_id = d.id1 AND p.supprimer_id = d.id2)
   AND NOT (EXISTS (SELECT 1 FROM membres WHERE id = d.id1)
            AND NOT EXISTS (SELECT 1 FROM membres WHERE id = d.id2));  -- « déjà fait » : ignorée

INSERT INTO problemes
SELECT 'decision_en_chaine_ou_double', p.garder_id, p.supprimer_id,
       'un ingrédient à supprimer est aussi gardé ailleurs, ou supprimé deux fois'
  FROM plan_decide p
 WHERE EXISTS (SELECT 1 FROM plan_decide q WHERE q.garder_id = p.supprimer_id)
    OR EXISTS (SELECT 1 FROM plan_decide q WHERE q.supprimer_id = p.supprimer_id AND q.garder_id <> p.garder_id);

-- 2.b Groupes automatiques (même utilisateur, même clé), hors ingrédients touchés par une décision.
CREATE TEMP TABLE plan_auto ON COMMIT DROP AS
SELECT m.id AS supprimer_id, k.id AS garder_id, m.user_id, 'auto'::text AS origine, NULL::text AS nom_final
  FROM membres m
  JOIN LATERAL (SELECT k.id FROM membres k
                 WHERE k.user_id = m.user_id AND k.cle = m.cle
                 ORDER BY k.refs DESC, (k.name = k.nom_cible) DESC, k.id
                 LIMIT 1) k ON true
 WHERE m.cle <> '' AND k.id <> m.id;

-- Un groupe automatique dont un membre est cité par une décision est « décidé » : les
-- décisions de Jeff remplacent la règle automatique, mais elles doivent couvrir tout le groupe.
CREATE TEMP TABLE groupes_decides ON COMMIT DROP AS
SELECT m.user_id, m.cle
  FROM membres m
 WHERE m.cle <> ''
   AND m.id IN (SELECT id1 FROM decisions WHERE type = 'fusion' UNION SELECT id2 FROM decisions WHERE type = 'fusion')
 GROUP BY m.user_id, m.cle
HAVING (SELECT count(*) FROM membres x WHERE x.user_id = m.user_id AND x.cle = m.cle) > 1;

DELETE FROM plan_auto a
 USING membres m
 WHERE m.id = a.supprimer_id
   AND (m.user_id, m.cle) IN (SELECT user_id, cle FROM groupes_decides);

INSERT INTO problemes
SELECT 'groupe_decide_incomplet', m.id, NULL,
       'cet ingrédient a le même nom qu''un autre déjà cité par une décision, mais n''est pas couvert par les décisions'
  FROM membres m JOIN groupes_decides g ON g.user_id = m.user_id AND g.cle = m.cle
 WHERE m.id NOT IN (SELECT garder_id FROM plan_decide UNION SELECT supprimer_id FROM plan_decide);

-- 2.c Règles propres aux groupes automatiques (les décisions les contournent volontairement).
INSERT INTO problemes
SELECT 'unite_par_defaut_incompatible', a.garder_id, a.supprimer_id,
       'unités par défaut sans équivalent entre elles : décision requise'
  FROM plan_auto a JOIN membres k ON k.id = a.garder_id JOIN membres s ON s.id = a.supprimer_id
 WHERE NOT pg_temp.unites_compatibles(k.default_unit, s.default_unit, coalesce(k.g, s.g));
INSERT INTO problemes
SELECT 'equivalence_differente', a.garder_id, a.supprimer_id,
       'deux équivalences renseignées avec des valeurs différentes : décision requise'
  FROM plan_auto a JOIN membres k ON k.id = a.garder_id JOIN membres s ON s.id = a.supprimer_id
 WHERE k.g IS NOT NULL AND s.g IS NOT NULL AND k.g <> s.g;

CREATE TEMP TABLE plan ON COMMIT DROP AS
SELECT supprimer_id, garder_id, user_id, origine, nom_final FROM plan_decide
UNION ALL
SELECT supprimer_id, garder_id, user_id, origine, nom_final FROM plan_auto;

-- Nom final imposé par une décision : ne doit entrer en conflit avec aucun autre ingrédient.
INSERT INTO problemes
SELECT 'nom_final_en_conflit', p.garder_id, NULL, 'le nom final demandé existe déjà pour cet utilisateur'
  FROM plan p
 WHERE p.nom_final IS NOT NULL AND p.nom_final <> ''
   AND EXISTS (SELECT 1 FROM membres o
                WHERE o.user_id = p.user_id AND o.id <> p.garder_id
                  AND o.id NOT IN (SELECT supprimer_id FROM plan)
                  AND lower(o.name) = lower(pg_temp.majuscule_initiale(p.nom_final)));

\echo '--- Plan de fusion'
SELECT count(*) FILTER (WHERE origine = 'auto') AS ingredients_a_supprimer_auto,
       count(DISTINCT garder_id) FILTER (WHERE origine = 'auto') AS groupes_auto,
       count(*) FILTER (WHERE origine = 'decision') AS ingredients_a_supprimer_decides,
       count(DISTINCT garder_id) FILTER (WHERE origine = 'decision') AS groupes_decides
  FROM plan;
\echo '--- Détail du plan (identifiants ; références = lignes de recettes, repas, stock, courses)'
SELECT p.origine, p.garder_id, p.supprimer_id,
       k.refs AS refs_gardee, s.refs AS refs_supprimee,
       k.default_unit AS unite_gardee, s.default_unit AS unite_supprimee,
       pg_temp.unites_compatibles(k.default_unit, s.default_unit, coalesce(k.g, s.g)) AS unites_compatibles
  FROM plan p JOIN membres k ON k.id = p.garder_id JOIN membres s ON s.id = p.supprimer_id
 ORDER BY p.origine, p.garder_id, p.supprimer_id;
\if :est_verbeux
  \echo '--- VERBEUX : noms (texte de l''utilisateur)'
  SELECT p.origine, k.name AS garde, s.name AS supprime
    FROM plan p JOIN membres k ON k.id = p.garder_id JOIN membres s ON s.id = p.supprimer_id
   ORDER BY 1, 2, 3;
\endif

-- ----------------------------------------------------------------------------
-- 3. Lignes touchées et conflits d'unicité
-- ----------------------------------------------------------------------------
CREATE TEMP TABLE lm ON COMMIT DROP AS
SELECT t.*, p.garder_id AS cible_id
  FROM (
    SELECT 'recipe_ingredients'::text AS tbl, id AS ligne_id, recipe_id AS conteneur, ingredient_id, unit,
           quantity AS q1, NULL::float8 AS q2, NULL::float8 AS q3, NULL::boolean AS cochee, NULL::date AS peremption
      FROM public.recipe_ingredients
    UNION ALL
    SELECT 'stock', id, user_id, ingredient_id, unit, quantity, NULL, NULL, NULL, expires_at
      FROM public.stock
    UNION ALL
    SELECT 'shopping_items', id, list_id, ingredient_id, unit,
           quantity_needed, quantity_in_stock, purchased_quantity, checked, NULL
      FROM public.shopping_items
    UNION ALL
    SELECT 'calendar_entry_consumptions', id, calendar_entry_id, ingredient_id, unit, quantity, NULL, NULL, NULL, NULL
      FROM public.calendar_entry_consumptions
  ) t
  JOIN (SELECT supprimer_id AS id, garder_id FROM plan
        UNION SELECT garder_id, garder_id FROM plan) p ON p.id = t.ingredient_id;

CREATE TEMP TABLE conflits ON COMMIT DROP AS
SELECT l.tbl, l.conteneur, l.cible_id,
       count(*) AS nb_lignes,
       count(DISTINCT l.unit) AS nb_unites,
       count(DISTINCT pg_temp.unite_famille(l.unit)) AS nb_familles,
       count(d.id1) AS nb_decisions,
       min(l.ligne_id) FILTER (WHERE d.id1 IS NOT NULL) AS ligne_decidee,
       min(l.ligne_id) FILTER (WHERE l.ingredient_id = l.cible_id) AS ligne_du_gardien,
       min(l.ligne_id) AS plus_petite_ligne
  FROM lm l
  LEFT JOIN decisions d ON d.type = 'ligne' AND d.id1 = l.ligne_id
 GROUP BY l.tbl, l.conteneur, l.cible_id
HAVING count(*) > 1;

ALTER TABLE conflits ADD COLUMN survivant_id text, ADD COLUMN unite "Unit", ADD COLUMN mode text,
  ADD COLUMN q1 float8, ADD COLUMN q2 float8, ADD COLUMN q3 float8, ADD COLUMN cochee boolean, ADD COLUMN peremption date;

UPDATE conflits SET
  survivant_id = coalesce(ligne_decidee, ligne_du_gardien, plus_petite_ligne),
  mode = CASE WHEN nb_decisions = 1 THEN 'decision'
              WHEN nb_decisions > 1 THEN 'BLOQUE'
              WHEN nb_familles > 1 AND :'lignes_non_sommables' = 'garder_gardien' AND ligne_du_gardien IS NOT NULL
                   AND tbl = 'shopping_items'
                   AND NOT coalesce((SELECT sl.validated FROM public.shopping_lists sl WHERE sl.id = conteneur), true)
                THEN 'regle'
              WHEN nb_familles > 1 THEN 'BLOQUE'
              WHEN nb_unites = 1 THEN 'somme'
              ELSE 'conversion' END;
UPDATE conflits c SET unite = l.unit FROM lm l WHERE l.ligne_id = c.survivant_id AND l.tbl = c.tbl;

-- Quantités fusionnées (modes somme, conversion et regle). En mode regle, seules les lignes
-- de la même famille d'unités que celle du gardien s'additionnent (convertir() renvoie NULL
-- pour les autres, qui sont supprimées).
UPDATE conflits c SET
  q1 = s.q1, q2 = s.q2, q3 = s.q3, cochee = s.cochee, peremption = s.peremption
  FROM (
    SELECT c2.tbl, c2.conteneur, c2.cible_id,
           sum(pg_temp.convertir(l.q1, l.unit, c2.unite)) AS q1,
           sum(pg_temp.convertir(l.q2, l.unit, c2.unite)) AS q2,
           sum(pg_temp.convertir(l.q3, l.unit, c2.unite)) AS q3,
           bool_and(l.cochee) FILTER (WHERE pg_temp.convertir(l.q1, l.unit, c2.unite) IS NOT NULL) AS cochee,
           min(l.peremption) FILTER (WHERE pg_temp.convertir(l.q1, l.unit, c2.unite) IS NOT NULL) AS peremption
      FROM conflits c2 JOIN lm l ON l.tbl = c2.tbl AND l.conteneur = c2.conteneur AND l.cible_id = c2.cible_id
     WHERE c2.mode IN ('somme', 'conversion', 'regle')
     GROUP BY c2.tbl, c2.conteneur, c2.cible_id
  ) s
 WHERE s.tbl = c.tbl AND s.conteneur = c.conteneur AND s.cible_id = c.cible_id;

INSERT INTO problemes
SELECT 'conflit_de_lignes_sans_decision', c.tbl, c.conteneur,
       'plusieurs lignes d''un même groupe dans une unité sans équivalent : ' || c.nb_lignes || ' lignes'
  FROM conflits c WHERE c.mode = 'BLOQUE' AND c.nb_decisions = 0;
INSERT INTO problemes
SELECT 'plusieurs_decisions_pour_un_conflit', c.tbl, c.conteneur, 'une seule ligne à garder par conflit'
  FROM conflits c WHERE c.nb_decisions > 1;
-- Ni une décision ni la règle ne peuvent supprimer une ligne de repas consommé, une ligne
-- d'achat (quantité achetée > 0) ni AUCUNE ligne d'une liste de courses validée.
INSERT INTO problemes
SELECT 'suppression_interdite', l.tbl, l.ligne_id,
       'ligne de repas consommé, d''achat ou de liste validée : corriger dans l''application'
  FROM conflits c JOIN lm l ON l.tbl = c.tbl AND l.conteneur = c.conteneur AND l.cible_id = c.cible_id
 WHERE (c.mode = 'decision' OR (c.mode = 'regle' AND pg_temp.unite_famille(l.unit) <> pg_temp.unite_famille(c.unite)))
   AND l.ligne_id <> c.survivant_id
   AND (l.tbl = 'calendar_entry_consumptions'
        OR (l.tbl = 'shopping_items'
            AND (coalesce(l.q3, 0) > 0
                 OR coalesce((SELECT sl.validated FROM public.shopping_lists sl WHERE sl.id = l.conteneur), true))));

\echo '--- Conflits d''unicité provoqués par la fusion (lignes à regrouper), par table et mode'
SELECT t.tbl,
       count(c.tbl) AS conflits,
       count(c.tbl) FILTER (WHERE c.mode = 'somme') AS somme_meme_unite,
       count(c.tbl) FILTER (WHERE c.mode = 'conversion') AS conversion_meme_famille,
       count(c.tbl) FILTER (WHERE c.mode = 'regle') AS regle_garder_gardien,
       count(c.tbl) FILTER (WHERE c.mode = 'decision') AS decides,
       count(c.tbl) FILTER (WHERE c.mode = 'BLOQUE') AS bloques
  FROM (VALUES ('recipe_ingredients'), ('stock'), ('shopping_items'), ('calendar_entry_consumptions')) AS t(tbl)
  LEFT JOIN conflits c ON c.tbl = t.tbl
 GROUP BY t.tbl ORDER BY t.tbl;
\echo '--- Conflits bloqués ou décidés (conteneur, lignes concernées et unités)'
SELECT c.tbl, c.conteneur, c.mode, c.cible_id AS ingredient_garde,
       string_agg(l.ligne_id || ':' || l.unit::text || CASE WHEN l.ingredient_id = c.cible_id THEN '*' ELSE '' END, ', ' ORDER BY l.ligne_id) AS lignes_et_unites_etoile_si_ingredient_garde
  FROM conflits c JOIN lm l ON l.tbl = c.tbl AND l.conteneur = c.conteneur AND l.cible_id = c.cible_id
 WHERE c.mode IN ('BLOQUE', 'decision', 'regle')
 GROUP BY c.tbl, c.conteneur, c.mode, c.cible_id ORDER BY 1, 2;

\echo '--- Lignes SUPPRIMÉES sur décision ou règle (ni additionnées ni conservées) : table, ligne, conteneur, unité, quantité, liste validée ?'
SELECT l.tbl, l.ligne_id, l.conteneur, l.unit AS unite, l.q1 AS quantite,
       CASE WHEN l.tbl = 'shopping_items'
            THEN (SELECT sl.validated FROM public.shopping_lists sl WHERE sl.id = l.conteneur) END AS liste_validee,
       l.q3 AS quantite_achetee, l.cible_id AS ingredient_garde
  FROM conflits c JOIN lm l ON l.tbl = c.tbl AND l.conteneur = c.conteneur AND l.cible_id = c.cible_id
 WHERE (c.mode = 'decision' OR (c.mode = 'regle' AND pg_temp.unite_famille(l.unit) <> pg_temp.unite_famille(c.unite)))
   AND l.ligne_id <> c.survivant_id
 ORDER BY l.tbl, l.conteneur, l.ligne_id;
\if :est_verbeux
  \echo '--- VERBEUX : lignes supprimées avec noms (texte de l''utilisateur)'
  SELECT l.tbl, i.name AS ingredient_supprime, g.name AS ingredient_garde, l.q1 AS quantite, l.unit AS unite,
         sl.period_start AS debut_liste, sl.validated AS liste_validee
    FROM conflits c JOIN lm l ON l.tbl = c.tbl AND l.conteneur = c.conteneur AND l.cible_id = c.cible_id
    JOIN public.ingredients i ON i.id = l.ingredient_id JOIN public.ingredients g ON g.id = l.cible_id
    LEFT JOIN public.shopping_lists sl ON l.tbl = 'shopping_items' AND sl.id = l.conteneur
   WHERE (c.mode = 'decision' OR (c.mode = 'regle' AND pg_temp.unite_famille(l.unit) <> pg_temp.unite_famille(c.unite)))
     AND l.ligne_id <> c.survivant_id
   ORDER BY sl.period_start, g.name;
\endif

\echo '--- Cas qui demandent une décision humaine'
SELECT code, count(*) AS nombre FROM problemes GROUP BY code ORDER BY code;
SELECT code, id1, id2, detail FROM problemes ORDER BY code, id1, id2;

SELECT (SELECT count(*) FROM problemes) > 0 AS a_decider,
       (SELECT count(*) FROM plan) > 0 AS a_fusionner \gset

-- ----------------------------------------------------------------------------
-- 4. Application (seulement s'il n'y a aucun cas à décider)
-- ----------------------------------------------------------------------------
\if :a_decider
  \echo '>>> ARRÊT : des cas demandent une décision (liste ci-dessus). Aucune modification n''est faite.'
  \if :est_reel
    SELECT pg_temp.arret('Des cas demandent une décision : voir la liste. Rien n''a été modifié.');
  \endif
\else
  \if :a_fusionner
    -- 4.1 Lignes perdantes supprimées, survivantes mises à jour, puis lignes restantes repointées.
    CREATE TEMP TABLE perdantes ON COMMIT DROP AS
    SELECT l.tbl, l.ligne_id
      FROM lm l JOIN conflits c ON c.tbl = l.tbl AND c.conteneur = l.conteneur AND c.cible_id = l.cible_id
     WHERE l.ligne_id <> c.survivant_id;

    DELETE FROM public.recipe_ingredients WHERE id IN (SELECT ligne_id FROM perdantes WHERE tbl = 'recipe_ingredients');
    DELETE FROM public.stock WHERE id IN (SELECT ligne_id FROM perdantes WHERE tbl = 'stock');
    DELETE FROM public.shopping_items WHERE id IN (SELECT ligne_id FROM perdantes WHERE tbl = 'shopping_items');
    DELETE FROM public.calendar_entry_consumptions WHERE id IN (SELECT ligne_id FROM perdantes WHERE tbl = 'calendar_entry_consumptions');

    UPDATE public.recipe_ingredients t SET quantity = c.q1, unit = c.unite
      FROM conflits c WHERE c.tbl = 'recipe_ingredients' AND c.survivant_id = t.id AND c.mode IN ('somme', 'conversion', 'regle');
    UPDATE public.stock t SET quantity = c.q1, unit = c.unite, expires_at = c.peremption, updated_at = now()
      FROM conflits c WHERE c.tbl = 'stock' AND c.survivant_id = t.id AND c.mode IN ('somme', 'conversion', 'regle');
    UPDATE public.shopping_items t SET quantity_needed = c.q1, quantity_in_stock = c.q2, purchased_quantity = c.q3,
                                       checked = c.cochee, unit = c.unite
      FROM conflits c WHERE c.tbl = 'shopping_items' AND c.survivant_id = t.id AND c.mode IN ('somme', 'conversion', 'regle');
    UPDATE public.calendar_entry_consumptions t SET quantity = c.q1, unit = c.unite
      FROM conflits c WHERE c.tbl = 'calendar_entry_consumptions' AND c.survivant_id = t.id AND c.mode IN ('somme', 'conversion', 'regle');

    UPDATE public.recipe_ingredients t SET ingredient_id = p.garder_id FROM plan p WHERE t.ingredient_id = p.supprimer_id;
    UPDATE public.stock t SET ingredient_id = p.garder_id FROM plan p WHERE t.ingredient_id = p.supprimer_id;
    UPDATE public.shopping_items t SET ingredient_id = p.garder_id FROM plan p WHERE t.ingredient_id = p.supprimer_id;
    UPDATE public.calendar_entry_consumptions t SET ingredient_id = p.garder_id FROM plan p WHERE t.ingredient_id = p.supprimer_id;

    -- 4.2 Équivalence reprise des membres supprimés si le gardé n'en a pas, avant leur suppression.
    CREATE TEMP TABLE reprise_equivalence ON COMMIT DROP AS
    SELECT DISTINCT ON (p.garder_id) p.garder_id, s.g
      FROM plan p JOIN membres s ON s.id = p.supprimer_id JOIN membres k ON k.id = p.garder_id
     WHERE k.g IS NULL AND s.g IS NOT NULL
     ORDER BY p.garder_id, s.refs DESC, s.id;

    -- 4.3 Suppression des ingrédients fusionnés : la contrainte Restrict refuse s'il reste une référence.
    DELETE FROM public.ingredients WHERE id IN (SELECT supprimer_id FROM plan);

    -- 4.4 Nom final et équivalence des ingrédients gardés.
    UPDATE public.ingredients i
       SET name = coalesce(nullif(pg_temp.majuscule_initiale(d.nom_final), ''), m.nom_cible),
           grams_per_tablespoon = coalesce(i.grams_per_tablespoon, r.g)
      FROM membres m
      LEFT JOIN (SELECT garder_id, max(nom_final) AS nom_final FROM plan GROUP BY garder_id) d ON d.garder_id = m.id
      LEFT JOIN reprise_equivalence r ON r.garder_id = m.id
     WHERE i.id = m.id AND m.id IN (SELECT garder_id FROM plan);

    -- 4.4b Lignes qui ont changé d'ingrédient et dont l'unité n'est PAS compatible avec l'unité
    -- par défaut (et l'équivalence) de l'ingrédient gardé : information, rien n'est corrigé.
    -- L'application refuse de générer une liste de courses sur une semaine qui contient une
    -- recette avec une telle ligne, et refuse de modifier la quantité de la ligne sans changer son unité.
    CREATE TEMP TABLE incoherences ON COMMIT DROP AS
    SELECT l.tbl, l.ligne_id, l.conteneur, l.ingredient_id AS ancien_ingredient, l.cible_id AS ingredient_garde,
           t.unit AS unite_ligne, i.default_unit AS unite_par_defaut
      FROM lm l
      JOIN (SELECT 'recipe_ingredients'::text AS tbl, id, unit FROM public.recipe_ingredients
            UNION ALL SELECT 'stock', id, unit FROM public.stock
            UNION ALL SELECT 'shopping_items', id, unit FROM public.shopping_items
            UNION ALL SELECT 'calendar_entry_consumptions', id, unit FROM public.calendar_entry_consumptions) t
        ON t.tbl = l.tbl AND t.id = l.ligne_id
      JOIN public.ingredients i ON i.id = l.cible_id
     WHERE l.ingredient_id <> l.cible_id
       AND NOT pg_temp.unites_compatibles(t.unit, i.default_unit, i.grams_per_tablespoon);
    \echo '--- Lignes passées sous un autre ingrédient avec une unité incompatible avec son unité par défaut (information)'
    SELECT t.tbl, count(i.tbl) AS lignes
      FROM (VALUES ('recipe_ingredients'), ('stock'), ('shopping_items'), ('calendar_entry_consumptions')) AS t(tbl)
      LEFT JOIN incoherences i ON i.tbl = t.tbl GROUP BY t.tbl ORDER BY t.tbl;
    SELECT i.tbl, i.ligne_id, i.conteneur, i.ancien_ingredient, i.ingredient_garde, i.unite_ligne, i.unite_par_defaut,
           CASE WHEN i.tbl = 'recipe_ingredients'
                THEN EXISTS (SELECT 1 FROM public.calendar_entries e
                              WHERE (e.recipe_id = i.conteneur OR e.actual_recipe_id = i.conteneur)
                                AND e.planned_date >= current_date) END AS recette_planifiee_a_venir
      FROM incoherences i ORDER BY i.tbl, i.conteneur, i.ligne_id;
    \if :est_verbeux
      \echo '--- VERBEUX : lignes de recette concernées (texte de l''utilisateur)'
      SELECT r.title AS recette, a.name AS ancien_ingredient, g.name AS ingredient_garde, ri.quantity AS quantite,
             i.unite_ligne, i.unite_par_defaut
        FROM incoherences i
        JOIN public.recipe_ingredients ri ON ri.id = i.ligne_id
        JOIN public.recipes r ON r.id = i.conteneur
        LEFT JOIN membres a ON a.id = i.ancien_ingredient
        JOIN public.ingredients g ON g.id = i.ingredient_garde
       WHERE i.tbl = 'recipe_ingredients' ORDER BY r.title;
    \endif
  \endif

  -- 4.5 Contrôles internes : quantités conservées, effectifs cohérents, plus aucun doublon.
  \echo '--- Contrôles internes avant la fin de la transaction'
  CREATE TEMP TABLE attendu ON COMMIT DROP AS
  SELECT a.tbl, a.conteneur, a.famille, a.mesure,
         a.total - coalesce((
           SELECT sum(v.valeur * pg_temp.unite_facteur(l.unit))
             FROM conflits c
             JOIN lm l ON l.tbl = c.tbl AND l.conteneur = c.conteneur AND l.cible_id = c.cible_id
                       AND l.ligne_id <> c.survivant_id
            CROSS JOIN LATERAL (VALUES ('quantite', l.q1), ('necessaire', l.q1), ('en_stock', l.q2), ('achetee', l.q3)) AS v(mesure, valeur)
            WHERE (c.mode = 'decision'
                   OR (c.mode = 'regle' AND pg_temp.unite_famille(l.unit) <> pg_temp.unite_famille(c.unite)))
              AND l.tbl = a.tbl AND l.conteneur = a.conteneur
              AND pg_temp.unite_famille(l.unit) = a.famille AND v.mesure = a.mesure
              AND ((a.tbl = 'shopping_items' AND v.mesure IN ('necessaire', 'en_stock', 'achetee'))
                   OR (a.tbl <> 'shopping_items' AND v.mesure = 'quantite'))
         ), 0) AS total
    FROM totaux_avant a;

  SELECT count(*) > 0 AS ecart FROM (
    SELECT 1
      FROM attendu e
      FULL JOIN pg_temp.totaux() f
        ON f.tbl = e.tbl AND f.conteneur = e.conteneur AND f.famille = e.famille AND f.mesure = e.mesure
     -- Tolérance : l'addition après conversion arrondit à 3 décimales de l'unité de la ligne
     -- gardée (comme l'application) ; pour une tasse (240 ml) cela fait jusqu'à 0,12 ml par ligne.
     WHERE abs(coalesce(e.total, 0) - coalesce(f.total, 0)) > 0.5
  ) x \gset
  \if :ecart
    SELECT pg_temp.arret('CONTRÔLE ÉCHOUÉ : une somme de quantités n''est pas conservée. Transaction annulée.');
  \endif
  \echo 'Quantités conservées (par recette, stock, repas et liste, par famille d''unités) : OK'
  \echo '--- À passer à verifier.sql avec -v ecarts_attendus=N : nombre de totaux (conteneur x famille x mesure) qui changent à cause des lignes supprimées par décision explicite (0 s''il n''y en a pas)'
  SELECT count(*) AS ecarts_attendus
    FROM attendu a JOIN totaux_avant b ON b.tbl = a.tbl AND b.conteneur = a.conteneur AND b.famille = a.famille AND b.mesure = a.mesure
   WHERE abs(a.total - b.total) > 0.05;

  SELECT t.tbl, a.n AS lignes_avant, t.n AS lignes_apres, a.n - t.n AS lignes_en_moins
    FROM effectifs_avant a
    JOIN (SELECT 'ingredients' AS tbl, count(*) AS n FROM public.ingredients
          UNION ALL SELECT 'recipe_ingredients', count(*) FROM public.recipe_ingredients
          UNION ALL SELECT 'stock', count(*) FROM public.stock
          UNION ALL SELECT 'shopping_items', count(*) FROM public.shopping_items
          UNION ALL SELECT 'calendar_entry_consumptions', count(*) FROM public.calendar_entry_consumptions) t USING (tbl)
   ORDER BY t.tbl;
  SELECT (SELECT n FROM effectifs_avant WHERE tbl = 'ingredients')
       - (SELECT count(*) FROM public.ingredients) <> (SELECT count(*) FROM plan) AS effectif_incoherent \gset
  \if :effectif_incoherent
    SELECT pg_temp.arret('CONTRÔLE ÉCHOUÉ : le nombre d''ingrédients supprimés ne correspond pas au plan.');
  \endif

  SELECT count(*) > 0 AS doublon_restant FROM (
    SELECT user_id, lower(name) FROM public.ingredients GROUP BY 1, 2 HAVING count(*) > 1) x \gset
  \if :doublon_restant
    SELECT pg_temp.arret('CONTRÔLE ÉCHOUÉ : il reste des ingrédients qui ne diffèrent que par la casse.');
  \endif
  \echo 'Doublons de lower(name) par utilisateur après fusion : 0 (OK)'
\endif

\ir 99-fin.sql
