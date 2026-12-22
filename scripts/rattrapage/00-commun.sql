-- ============================================================================
-- 00-commun.sql : en-tête commun des scripts de rattrapage (inclus par \ir).
-- Ne se lance pas seul.
--
-- Ce fichier :
--   1. lit les variables psql (mode, verbeux) ;
--   2. ouvre UNE transaction, pose des délais et verrouille les tables touchées ;
--   3. vérifie les préconditions et s'arrête avec un message clair sinon ;
--   4. définit des fonctions temporaires (elles disparaissent avec la session).
--
-- Variables psql (option -v de psql) :
--   mode=simulation  (défaut) la transaction se termine par ROLLBACK : rien n'est enregistré.
--   mode=reel        la transaction se termine par COMMIT.
--   verbeux=1        affiche aussi des exemples de TEXTE (titres, noms) : à réserver à la
--                    copie locale ou à un terminal privé. Sans cette variable, la sortie ne
--                    contient que des comptes et des identifiants.
--
-- Aucune donnée de l'application n'est écrite dans ce fichier.
-- ============================================================================

\set ON_ERROR_STOP on
\set QUIET on
\pset pager off
\pset null '(null)'

\if :{?mode}
\else
  \set mode simulation
\endif
\if :{?verbeux}
\else
  \set verbeux 0
\endif

BEGIN;

-- Un blocage de verrou ou une requête trop longue fait échouer le script (donc ROLLBACK)
-- plutôt que de geler l'application.
SET LOCAL lock_timeout = '15s';
SET LOCAL statement_timeout = '120s';

CREATE FUNCTION pg_temp.arret(message text) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '%', message;
END $$;

SELECT (:'mode' = 'reel') AS est_reel,
       (:'mode' IN ('simulation', 'reel')) AS mode_ok,
       (:'verbeux' = '1') AS est_verbeux \gset
\if :mode_ok
\else
  SELECT pg_temp.arret('MODE INCONNU : utiliser -v mode=simulation (défaut) ou -v mode=reel.');
\endif

\if :{?silencieux}
\else
  \if :{?sans_verrou}
    \echo '>>> LECTURE SEULE : ce script ne modifie rien.'
  \else
    \if :est_reel
      \echo '>>> MODE RÉEL : la transaction sera VALIDÉE (COMMIT) à la fin si tout réussit.'
    \else
      \echo '>>> MODE SIMULATION : la transaction sera ANNULÉE (ROLLBACK) à la fin, rien ne sera enregistré.'
    \endif
  \endif
\endif

-- Les écritures de l'application sont bloquées (les lectures continuent) pendant la durée
-- de la transaction, pour que le script voie un état stable.
-- (verifier.sql et capturer-totaux.sql, qui ne font que lire, définissent sans_verrou.)
\if :{?sans_verrou}
\else
  LOCK TABLE public.ingredients, public.recipes, public.recipe_steps,
             public.recipe_ingredients, public.stock, public.shopping_items,
             public.calendar_entry_consumptions
    IN SHARE ROW EXCLUSIVE MODE;
\endif

-- ----------------------------------------------------------------------------
-- Préconditions
-- ----------------------------------------------------------------------------
DO $$
DECLARE
  manque text;
BEGIN
  IF current_setting('server_version_num')::int < 140000 THEN
    RAISE EXCEPTION 'PRÉCONDITION : PostgreSQL 14 ou plus requis (fonction normalize).';
  END IF;
  IF current_setting('server_encoding') <> 'UTF8' THEN
    RAISE EXCEPTION 'PRÉCONDITION : la base doit être en UTF8.';
  END IF;

  -- Colonnes attendues (schéma de la migration 20261124100000).
  SELECT string_agg(e.t || '.' || e.c, ', ') INTO manque
  FROM (VALUES
    ('recipes', 'id'), ('recipes', 'user_id'), ('recipes', 'title'), ('recipes', 'description'),
    ('recipe_steps', 'id'), ('recipe_steps', 'instruction'),
    ('ingredients', 'id'), ('ingredients', 'user_id'), ('ingredients', 'name'),
    ('ingredients', 'default_unit'), ('ingredients', 'grams_per_tablespoon'),
    ('recipe_ingredients', 'id'), ('recipe_ingredients', 'recipe_id'),
    ('recipe_ingredients', 'ingredient_id'), ('recipe_ingredients', 'quantity'), ('recipe_ingredients', 'unit'),
    ('calendar_entry_consumptions', 'id'), ('calendar_entry_consumptions', 'calendar_entry_id'),
    ('calendar_entry_consumptions', 'ingredient_id'), ('calendar_entry_consumptions', 'quantity'),
    ('calendar_entry_consumptions', 'unit'),
    ('stock', 'id'), ('stock', 'user_id'), ('stock', 'ingredient_id'), ('stock', 'quantity'),
    ('stock', 'unit'), ('stock', 'expires_at'), ('stock', 'updated_at'),
    ('shopping_items', 'id'), ('shopping_items', 'list_id'), ('shopping_items', 'ingredient_id'),
    ('shopping_items', 'quantity_needed'), ('shopping_items', 'quantity_in_stock'),
    ('shopping_items', 'unit'), ('shopping_items', 'checked'), ('shopping_items', 'purchased_quantity'),
    ('shopping_lists', 'id'), ('shopping_lists', 'validated')
  ) AS e(t, c)
  WHERE NOT EXISTS (
    SELECT 1 FROM information_schema.columns
    WHERE table_schema = 'public' AND table_name = e.t AND column_name = e.c);
  IF manque IS NOT NULL THEN
    RAISE EXCEPTION 'PRÉCONDITION : colonnes absentes (schéma inattendu) : %', manque;
  END IF;

  -- Les contraintes d'unicité sur lesquelles repose la logique de fusion.
  SELECT string_agg(e.i, ', ') INTO manque
  FROM (VALUES
    ('ingredients_user_id_name_key'),
    ('recipe_ingredients_recipe_id_ingredient_id_key'),
    ('calendar_entry_consumptions_calendar_entry_id_ingredient_id_key'),
    ('stock_user_id_ingredient_id_key'),
    ('shopping_items_list_id_ingredient_id_key')
  ) AS e(i)
  WHERE NOT EXISTS (SELECT 1 FROM pg_indexes WHERE schemaname = 'public' AND indexname = e.i);
  IF manque IS NOT NULL THEN
    RAISE EXCEPTION 'PRÉCONDITION : index d''unicité absents (schéma inattendu) : %', manque;
  END IF;

  -- Les dix valeurs de l'énumération Unit : la table de conversion en dépend.
  IF (SELECT array_agg(v::text ORDER BY v::text) FROM unnest(enum_range(NULL::"Unit")) AS v)
     IS DISTINCT FROM ARRAY['CL','CUILLERE_A_CAFE','CUILLERE_A_SOUPE','G','KG','L','ML','PIECE','PINCEE','TASSE'] THEN
    RAISE EXCEPTION 'PRÉCONDITION : l''énumération Unit a changé : mettre à jour pg_temp.unite_famille dans 00-commun.sql.';
  END IF;

  -- Migrations Prisma : celle de source_url doit être terminée, aucune ne doit être en échec.
  IF NOT EXISTS (SELECT 1 FROM public._prisma_migrations
                 WHERE migration_name = '20261124100000_add_recipe_source_url' AND finished_at IS NOT NULL) THEN
    RAISE EXCEPTION 'PRÉCONDITION : la migration 20261124100000_add_recipe_source_url n''est pas terminée dans _prisma_migrations.';
  END IF;
  IF EXISTS (SELECT 1 FROM public._prisma_migrations WHERE finished_at IS NULL AND rolled_back_at IS NULL) THEN
    RAISE EXCEPTION 'PRÉCONDITION : une migration Prisma est en échec ou en cours dans _prisma_migrations.';
  END IF;

  -- La mise en majuscule dépend de la locale de la base : elle doit connaître les accents.
  IF upper('é') <> 'É' OR upper('œ') <> 'Œ' OR upper('ÿ') <> 'Ÿ' OR upper('ç') <> 'Ç' THEN
    RAISE EXCEPTION 'PRÉCONDITION : la locale de la base ne met pas les lettres accentuées en majuscule (upper).';
  END IF;
END $$;

-- ----------------------------------------------------------------------------
-- Fonctions temporaires (disparaissent à la fin de la session)
-- ----------------------------------------------------------------------------

-- Une passe de décodage : « &lt; » en « < », « &gt; » en « > », « &amp; » en « & ».
-- L'ordre compte : « &amp; » est traité en dernier pour que « &amp;lt; » ne devienne
-- que « &lt; » (un niveau d'encodage retiré par passe).
CREATE FUNCTION pg_temp.decode_une_passe(v text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT replace(replace(replace(v, '&lt;', '<'), '&gt;', '>'), '&amp;', '&')
$$;

-- Décodage répété jusqu'à stabilité (valeurs doublement encodées : « &amp;amp; »).
-- Renvoie le texte décodé ; plafonné à 10 passes (une valeur qui en demande plus est suspecte).
CREATE FUNCTION pg_temp.decode_tout(v text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  courant text := v;
  suivant text;
  n int := 0;
BEGIN
  IF v IS NULL THEN RETURN NULL; END IF;
  LOOP
    suivant := pg_temp.decode_une_passe(courant);
    EXIT WHEN suivant = courant;
    courant := suivant;
    n := n + 1;
    IF n >= 10 THEN RAISE EXCEPTION 'décodage : plus de 10 passes, valeur suspecte'; END IF;
  END LOOP;
  RETURN courant;
END $$;

-- Nombre de passes nécessaires (0 = rien à décoder).
CREATE FUNCTION pg_temp.decode_passes(v text) RETURNS int LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  courant text := v;
  suivant text;
  n int := 0;
BEGIN
  IF v IS NULL THEN RETURN 0; END IF;
  LOOP
    suivant := pg_temp.decode_une_passe(courant);
    EXIT WHEN suivant = courant;
    courant := suivant;
    n := n + 1;
    IF n >= 10 THEN RETURN n; END IF;
  END LOOP;
  RETURN n;
END $$;

-- Équivalent de `value.trim().replace(/\s+/g, ' ')` de src/common/capitalize.ts.
-- La classe de caractères est celle de \s en JavaScript (espaces ASCII, U+00A0, U+1680,
-- U+2000 à U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF).
CREATE FUNCTION pg_temp.espaces_normalises(v text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT regexp_replace(
           regexp_replace(
             regexp_replace(v, '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+', ' ', 'g'),
             '^ ', ''),
           ' $', '')
$$;

-- Équivalent de capitalizeFirst (src/common/capitalize.ts) : espaces normalisés, première
-- lettre (premier POINT DE CODE) en majuscule, reste inchangé ; aucun changement quand la
-- majuscule s'écrit en plusieurs lettres (« ß », « ﬁ »).
CREATE FUNCTION pg_temp.majuscule_initiale(v text) RETURNS text LANGUAGE plpgsql IMMUTABLE AS $$
DECLARE
  t text;
  premier text;
  maj text;
BEGIN
  IF v IS NULL THEN RETURN NULL; END IF;
  t := pg_temp.espaces_normalises(v);
  IF t = '' THEN RETURN t; END IF;
  premier := left(t, 1);
  -- Grec étendu à iota souscrit (U+1F80-1F87, U+1F90-1F97, U+1FA0-1FA7, U+1FB3, U+1FC3, U+1FF3) : JavaScript
  -- les met en majuscule sur DEUX lettres (donc ne change rien), alors que upper() de
  -- PostgreSQL ne fait qu'une correspondance simple. Écart relevé en comparant les deux
  -- sur tous les points de code ; sans effet sur le français.
  IF ascii(premier) BETWEEN 8064 AND 8071 OR ascii(premier) BETWEEN 8080 AND 8087
     OR ascii(premier) BETWEEN 8096 AND 8103 OR ascii(premier) IN (8115, 8131, 8179) THEN
    RETURN t;
  END IF;
  maj := upper(premier);
  IF char_length(maj) <> 1 THEN RETURN t; END IF;
  RETURN maj || substr(t, 2);
END $$;

-- Clé de rapprochement de l'application (normalizeIngredientName de
-- src/recipe-import/parsers/catalog-matcher.ts) : casse, accents, « œ » lu « oe »,
-- pluriel simple retiré mot à mot. Appliquée au texte DÉCODÉ.
CREATE FUNCTION pg_temp.cle_ingredient(v text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT btrim(string_agg(CASE WHEN char_length(w) > 3 THEN regexp_replace(w, '[sx]$', '') ELSE w END, ' ' ORDER BY ord))
  FROM regexp_split_to_table(
         replace(
           lower(regexp_replace(
                   normalize(replace(replace(replace(replace(pg_temp.decode_tout(v), 'œ', 'oe'), 'Œ', 'oe'), 'æ', 'ae'), 'Æ', 'ae'), NFD),
                   '[\u0300-\u036f]', '', 'g')),
           '’', ''''),
         '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+') WITH ORDINALITY AS t(w, ord)
$$;

-- Familles et facteurs d'unités (src/common/units.ts) : masse en g, volume en ml.
CREATE FUNCTION pg_temp.unite_famille(u "Unit") RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE u::text
    WHEN 'G' THEN 'MASSE' WHEN 'KG' THEN 'MASSE'
    WHEN 'PIECE' THEN 'PIECE' WHEN 'PINCEE' THEN 'PINCEE'
    ELSE 'VOLUME' END
$$;

CREATE FUNCTION pg_temp.unite_facteur(u "Unit") RETURNS float8 LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE u::text
    WHEN 'G' THEN 1 WHEN 'KG' THEN 1000
    WHEN 'ML' THEN 1 WHEN 'CL' THEN 10 WHEN 'L' THEN 1000
    WHEN 'CUILLERE_A_SOUPE' THEN 15 WHEN 'CUILLERE_A_CAFE' THEN 5 WHEN 'TASSE' THEN 240
    ELSE 1 END
$$;

-- Conversion SANS équivalence d'ingrédient : même unité (inchangée) ou même famille
-- (arrondie à 3 décimales comme roundQuantity). NULL si les familles diffèrent : la
-- conversion masse/volume demande une décision humaine.
CREATE FUNCTION pg_temp.convertir(q float8, de "Unit", vers "Unit") RETURNS float8 LANGUAGE sql IMMUTABLE AS $$
  SELECT CASE
    WHEN de = vers THEN q
    WHEN pg_temp.unite_famille(de) <> pg_temp.unite_famille(vers) THEN NULL
    ELSE round((q * pg_temp.unite_facteur(de) / pg_temp.unite_facteur(vers))::numeric, 3)::float8
  END
$$;

-- Compatibilité d'une unité avec celle d'un ingrédient (areUnitsCompatible de units.ts).
CREATE FUNCTION pg_temp.unites_compatibles(a "Unit", b "Unit", g float8) RETURNS boolean LANGUAGE sql IMMUTABLE AS $$
  SELECT pg_temp.unite_famille(a) = pg_temp.unite_famille(b)
      OR (ARRAY[pg_temp.unite_famille(a), pg_temp.unite_famille(b)] @> ARRAY['MASSE', 'VOLUME']
          AND (coalesce(g, 0) > 0
               OR a IN ('CUILLERE_A_SOUPE', 'CUILLERE_A_CAFE')
               OR b IN ('CUILLERE_A_SOUPE', 'CUILLERE_A_CAFE')))
$$;

-- Totaux de quantités par recette, stock, repas consommé et liste de courses, par famille
-- d'unités (masse en g, volume en ml, pièces, pincées). Sert à prouver qu'une fusion
-- conserve les quantités (83-fusion-des-doublons.sql, capturer-totaux.sql, verifier.sql).
CREATE FUNCTION pg_temp.totaux() RETURNS TABLE (tbl text, conteneur text, famille text, mesure text, total float8)
LANGUAGE sql STABLE AS $$
  SELECT 'recipe_ingredients', recipe_id, pg_temp.unite_famille(unit), 'quantite',
         sum(quantity * pg_temp.unite_facteur(unit))
    FROM public.recipe_ingredients GROUP BY 1, 2, 3, 4
  UNION ALL
  SELECT 'stock', user_id, pg_temp.unite_famille(unit), 'quantite',
         sum(quantity * pg_temp.unite_facteur(unit))
    FROM public.stock GROUP BY 1, 2, 3, 4
  UNION ALL
  SELECT 'calendar_entry_consumptions', calendar_entry_id, pg_temp.unite_famille(unit), 'quantite',
         sum(quantity * pg_temp.unite_facteur(unit))
    FROM public.calendar_entry_consumptions GROUP BY 1, 2, 3, 4
  UNION ALL
  SELECT 'shopping_items', list_id, pg_temp.unite_famille(unit), m.mesure,
         sum(m.valeur * pg_temp.unite_facteur(unit))
    FROM public.shopping_items,
         LATERAL (VALUES ('necessaire', quantity_needed), ('en_stock', quantity_in_stock),
                         ('achetee', purchased_quantity)) AS m(mesure, valeur)
   GROUP BY 1, 2, 3, 4
$$;
