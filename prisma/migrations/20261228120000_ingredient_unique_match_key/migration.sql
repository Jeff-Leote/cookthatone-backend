-- Unicite des quasi-doublons d'ingredients, par utilisateur (B#145).
--
-- Pourquoi : "Oeuf" et "[ligature oe]uf", "Creme" et "Cr[e accent grave]me", "Tomate" et "Tomates"
-- designent le meme ingredient mais passaient les deux contraintes existantes
-- (@@unique([userId, name]) et l'index lower(name) de B#82), qui ne comparent que le
-- texte et la casse. Decision de Jeff (2026-12-27) : les bloquer a la creation, au
-- renommage et a l'import. Cet index rend la regle vraie au niveau base, y compris
-- contre deux requetes concurrentes.
--
-- Cle de comparaison : la fonction ingredient_match_key reproduit EXACTEMENT
-- normalizeIngredientName (src/recipe-import/parsers/catalog-matcher.ts), dans cet ordre :
--   1. la ligature oe (U+0153, U+0152) lue "oe", la ligature ae (U+00E6, U+00C6) lue "ae" ;
--   2. decomposition Unicode NFD, puis retrait des marques combinantes U+0300 a U+036F
--      (les accents) ;
--   3. minuscules (sigma majuscule final lu comme JavaScript : regle Final_Sigma) ;
--   4. apostrophe typographique U+2019 ramenee a l'apostrophe droite ;
--   5. decoupage en mots sur les espaces (classe \s de JavaScript : espaces ASCII,
--      U+00A0, U+1680, U+2000 a U+200A, U+2028, U+2029, U+202F, U+205F, U+3000, U+FEFF) ;
--   6. pour chaque mot de plus de 3 caracteres, retrait d'un "s" ou d'un "x" final
--      (pluriel simple) ; la longueur est comptee en unites UTF-16 comme le fait
--      JavaScript (un caractere hors plan de base compte pour 2) ;
--   7. mots rejoints par une espace, espaces de debut et de fin retirees.
-- Aucune extension (pas de unaccent) : seulement des fonctions integrees. Le texte saisi
-- a deja ete mis en NFC par normalizeText (B#140) ; la cle ne depend pas de cette etape,
-- NFD donnant le meme resultat depuis NFC ou depuis la forme decomposee.
--
-- Additive : une fonction et un index n'affectent ni colonne ni ligne ; le code deja
-- deploye les ignore. @@unique([userId, name]) et l'index lower(name) restent en place.
-- Une violation leve la meme erreur Prisma (P2002) : la reponse 409 "Cet ingredient
-- existe deja" est inchangee. Aucune colonne ajoutee, schema.prisma inchange.
--
-- Reversibilite (aucune donnee perdue) :
--   DROP INDEX "ingredients_user_id_match_key_key";
--   DROP FUNCTION public.ingredient_match_key(text);
-- Pour rejouer la migration apres ces DROP : supprimer sa ligne de _prisma_migrations
-- (`prisma migrate resolve --rolled-back` ne vaut que pour une migration en echec).
--
-- ATTENTION : l'index stocke le resultat de la fonction. Ne jamais modifier le corps de
-- ingredient_match_key dans une migration ulterieure sans recreer l'index (DROP INDEX,
-- precondition de doublons, CREATE INDEX) : un index construit avec l'ancienne regle
-- serait incoherent avec la nouvelle. Pas de CREATE OR REPLACE : toute evolution passe par
-- une nouvelle fonction (suffixe _v2) et un nouvel index, puis suppression de l'ancien.
--
-- IMMUTABLE n'est vrai qu'en pratique : le resultat depend de lower() et des tables Unicode
-- de PostgreSQL. Apres une montee de version majeure de PostgreSQL ou de la bibliotheque C
-- du serveur : REINDEX INDEX ingredients_user_id_match_key_key (idem pour l'index lower(name)
-- de B#82). En locale C, lower() ne met en minuscule que l'ASCII : l'index reste coherent
-- mais moins strict hors alphabet latin.
--
-- Ajout manuel dans le SQL de la migration : Prisma ne modelise ni les fonctions ni les
-- index sur expression (ingredient_match_key("name")) ; l'index n'apparait donc pas dans
-- schema.prisma et `prisma migrate diff` ne signale aucune derive. Meme convention que
-- l'index lower(name) (20261220230000_ingredient_unique_lower_name) et que la contrainte
-- d'exclusion GiST de shopping_lists (20260808080402_shopping_list_date_range) : un
-- commentaire dans le SQL et dans le skill cookthatone-data-model.
--
-- Precondition : le conteneur lance `prisma migrate deploy` a chaque demarrage. Si
-- CREATE UNIQUE INDEX echouait sur un doublon, Prisma marquerait la migration en
-- echec et bloquerait le deploiement (erreur P3009, `prisma migrate resolve`). Le bloc
-- DO ci-dessous s'arrete avant, avec un message lisible : comptes et identifiants
-- d'utilisateurs seulement, jamais un nom d'ingredient dans les journaux. Il rend
-- l'echec lisible mais ne l'evite pas : la fusion ou le renommage des quasi-doublons
-- existants (plan valide, simulation et sauvegarde ; voir le ticket #145) doit avoir ete
-- execute et verifie en production AVANT la fusion de cette migration.

-- Fonctions integrees seulement (normalize exige PostgreSQL 13 et un encodage UTF8) :
-- verification explicite pour un message clair plutot qu'une erreur au milieu de l'index.
DO $$
BEGIN
  IF current_setting('server_version_num')::int < 130000 THEN
    RAISE EXCEPTION 'Migration B#145 impossible : PostgreSQL 13 ou plus est requis (fonction normalize).';
  END IF;
  IF current_setting('server_encoding') <> 'UTF8' THEN
    RAISE EXCEPTION 'Migration B#145 impossible : la base doit etre en UTF8 (fonction normalize).';
  END IF;
END $$;

-- CreateFunction
CREATE FUNCTION public.ingredient_match_key(v text) RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT PARALLEL SAFE AS $$
DECLARE
  -- Lettres a casse qui ne sont pas des caracteres ignores (Cased moins Case_Ignorable,
  -- Unicode 16 : un modificateur comme U+02B0 est ignore, pas une lettre), pour la regle du
  -- sigma final ci-dessous ; meme lecture que ICU, donc que toLowerCase de JavaScript.
  lettres constant text := 'A-Za-z\u00aa\u00b5\u00ba\u00c0-\u00d6\u00d8-\u00f6\u00f8-\u01ba\u01bc-\u01bf\u01c4-\u0293\u0295-\u02af\u0370-\u0373\u0376-\u0377\u037b-\u037d\u037f\u0386\u0388-\u038a\u038c\u038e-\u03a1\u03a3-\u03f5\u03f7-\u0481\u048a-\u052f\u0531-\u0556\u0560-\u0588\u10a0-\u10c5\u10c7\u10cd\u10d0-\u10fa\u10fd-\u10ff\u13a0-\u13f5\u13f8-\u13fd\u1c80-\u1c8a\u1c90-\u1cba\u1cbd-\u1cbf\u1d00-\u1d2b\u1d6b-\u1d77\u1d79-\u1d9a\u1e00-\u1f15\u1f18-\u1f1d\u1f20-\u1f45\u1f48-\u1f4d\u1f50-\u1f57\u1f59\u1f5b\u1f5d\u1f5f-\u1f7d\u1f80-\u1fb4\u1fb6-\u1fbc\u1fbe\u1fc2-\u1fc4\u1fc6-\u1fcc\u1fd0-\u1fd3\u1fd6-\u1fdb\u1fe0-\u1fec\u1ff2-\u1ff4\u1ff6-\u1ffc\u2102\u2107\u210a-\u2113\u2115\u2119-\u211d\u2124\u2126\u2128\u212a-\u212d\u212f-\u2134\u2139\u213c-\u213f\u2145-\u2149\u214e\u2160-\u217f\u2183-\u2184\u24b6-\u24e9\u2c00-\u2c7b\u2c7e-\u2ce4\u2ceb-\u2cee\u2cf2-\u2cf3\u2d00-\u2d25\u2d27\u2d2d\ua640-\ua66d\ua680-\ua69b\ua722-\ua76f\ua771-\ua787\ua78b-\ua78e\ua790-\ua7cd\ua7d0-\ua7d1\ua7d3\ua7d5-\ua7dc\ua7f5-\ua7f6\ua7fa\uab30-\uab5a\uab60-\uab68\uab70-\uabbf\ufb00-\ufb06\ufb13-\ufb17\uff21-\uff3a\uff41-\uff5a\U00010400-\U0001044f\U000104b0-\U000104d3\U000104d8-\U000104fb\U00010570-\U0001057a\U0001057c-\U0001058a\U0001058c-\U00010592\U00010594-\U00010595\U00010597-\U000105a1\U000105a3-\U000105b1\U000105b3-\U000105b9\U000105bb-\U000105bc\U00010c80-\U00010cb2\U00010cc0-\U00010cf2\U00010d50-\U00010d65\U00010d70-\U00010d85\U000118a0-\U000118df\U00016e40-\U00016e7f\U0001d400-\U0001d454\U0001d456-\U0001d49c\U0001d49e-\U0001d49f\U0001d4a2\U0001d4a5-\U0001d4a6\U0001d4a9-\U0001d4ac\U0001d4ae-\U0001d4b9\U0001d4bb\U0001d4bd-\U0001d4c3\U0001d4c5-\U0001d505\U0001d507-\U0001d50a\U0001d50d-\U0001d514\U0001d516-\U0001d51c\U0001d51e-\U0001d539\U0001d53b-\U0001d53e\U0001d540-\U0001d544\U0001d546\U0001d54a-\U0001d550\U0001d552-\U0001d6a5\U0001d6a8-\U0001d6c0\U0001d6c2-\U0001d6da\U0001d6dc-\U0001d6fa\U0001d6fc-\U0001d714\U0001d716-\U0001d734\U0001d736-\U0001d74e\U0001d750-\U0001d76e\U0001d770-\U0001d788\U0001d78a-\U0001d7a8\U0001d7aa-\U0001d7c2\U0001d7c4-\U0001d7cb\U0001df00-\U0001df09\U0001df0b-\U0001df1e\U0001df25-\U0001df2a\U0001e900-\U0001e943\U0001f130-\U0001f149\U0001f150-\U0001f169\U0001f170-\U0001f189';
  -- Caracteres ignores entre la lettre et le sigma (Case_Ignorable d'Unicode 16 : apostrophes,
  -- signes diacritiques, caracteres de forme, modificateurs).
  neutres constant text := '''\u002e\u003a\u005e\u0060\u00a8\u00ad\u00af\u00b4\u00b7-\u00b8\u02b0-\u036f\u0374-\u0375\u037a\u0384-\u0385\u0387\u0483-\u0489\u0559\u055f\u0591-\u05bd\u05bf\u05c1-\u05c2\u05c4-\u05c5\u05c7\u05f4\u0600-\u0605\u0610-\u061a\u061c\u0640\u064b-\u065f\u0670\u06d6-\u06dd\u06df-\u06e8\u06ea-\u06ed\u070f\u0711\u0730-\u074a\u07a6-\u07b0\u07eb-\u07f5\u07fa\u07fd\u0816-\u082d\u0859-\u085b\u0888\u0890-\u0891\u0897-\u089f\u08c9-\u0902\u093a\u093c\u0941-\u0948\u094d\u0951-\u0957\u0962-\u0963\u0971\u0981\u09bc\u09c1-\u09c4\u09cd\u09e2-\u09e3\u09fe\u0a01-\u0a02\u0a3c\u0a41-\u0a42\u0a47-\u0a48\u0a4b-\u0a4d\u0a51\u0a70-\u0a71\u0a75\u0a81-\u0a82\u0abc\u0ac1-\u0ac5\u0ac7-\u0ac8\u0acd\u0ae2-\u0ae3\u0afa-\u0aff\u0b01\u0b3c\u0b3f\u0b41-\u0b44\u0b4d\u0b55-\u0b56\u0b62-\u0b63\u0b82\u0bc0\u0bcd\u0c00\u0c04\u0c3c\u0c3e-\u0c40\u0c46-\u0c48\u0c4a-\u0c4d\u0c55-\u0c56\u0c62-\u0c63\u0c81\u0cbc\u0cbf\u0cc6\u0ccc-\u0ccd\u0ce2-\u0ce3\u0d00-\u0d01\u0d3b-\u0d3c\u0d41-\u0d44\u0d4d\u0d62-\u0d63\u0d81\u0dca\u0dd2-\u0dd4\u0dd6\u0e31\u0e34-\u0e3a\u0e46-\u0e4e\u0eb1\u0eb4-\u0ebc\u0ec6\u0ec8-\u0ece\u0f18-\u0f19\u0f35\u0f37\u0f39\u0f71-\u0f7e\u0f80-\u0f84\u0f86-\u0f87\u0f8d-\u0f97\u0f99-\u0fbc\u0fc6\u102d-\u1030\u1032-\u1037\u1039-\u103a\u103d-\u103e\u1058-\u1059\u105e-\u1060\u1071-\u1074\u1082\u1085-\u1086\u108d\u109d\u10fc\u135d-\u135f\u1712-\u1714\u1732-\u1733\u1752-\u1753\u1772-\u1773\u17b4-\u17b5\u17b7-\u17bd\u17c6\u17c9-\u17d3\u17d7\u17dd\u180b-\u180f\u1843\u1885-\u1886\u18a9\u1920-\u1922\u1927-\u1928\u1932\u1939-\u193b\u1a17-\u1a18\u1a1b\u1a56\u1a58-\u1a5e\u1a60\u1a62\u1a65-\u1a6c\u1a73-\u1a7c\u1a7f\u1aa7\u1ab0-\u1ace\u1b00-\u1b03\u1b34\u1b36-\u1b3a\u1b3c\u1b42\u1b6b-\u1b73\u1b80-\u1b81\u1ba2-\u1ba5\u1ba8-\u1ba9\u1bab-\u1bad\u1be6\u1be8-\u1be9\u1bed\u1bef-\u1bf1\u1c2c-\u1c33\u1c36-\u1c37\u1c78-\u1c7d\u1cd0-\u1cd2\u1cd4-\u1ce0\u1ce2-\u1ce8\u1ced\u1cf4\u1cf8-\u1cf9\u1d2c-\u1d6a\u1d78\u1d9b-\u1dff\u1fbd\u1fbf-\u1fc1\u1fcd-\u1fcf\u1fdd-\u1fdf\u1fed-\u1fef\u1ffd-\u1ffe\u200b-\u200f\u2018-\u2019\u2024\u2027\u202a-\u202e\u2060-\u2064\u2066-\u206f\u2071\u207f\u2090-\u209c\u20d0-\u20f0\u2c7c-\u2c7d\u2cef-\u2cf1\u2d6f\u2d7f\u2de0-\u2dff\u2e2f\u3005\u302a-\u302d\u3031-\u3035\u303b\u3099-\u309e\u30fc-\u30fe\ua015\ua4f8-\ua4fd\ua60c\ua66f-\ua672\ua674-\ua67d\ua67f\ua69c-\ua69f\ua6f0-\ua6f1\ua700-\ua721\ua770\ua788-\ua78a\ua7f2-\ua7f4\ua7f8-\ua7f9\ua802\ua806\ua80b\ua825-\ua826\ua82c\ua8c4-\ua8c5\ua8e0-\ua8f1\ua8ff\ua926-\ua92d\ua947-\ua951\ua980-\ua982\ua9b3\ua9b6-\ua9b9\ua9bc-\ua9bd\ua9cf\ua9e5-\ua9e6\uaa29-\uaa2e\uaa31-\uaa32\uaa35-\uaa36\uaa43\uaa4c\uaa70\uaa7c\uaab0\uaab2-\uaab4\uaab7-\uaab8\uaabe-\uaabf\uaac1\uaadd\uaaec-\uaaed\uaaf3-\uaaf4\uaaf6\uab5b-\uab5f\uab69-\uab6b\uabe5\uabe8\uabed\ufb1e\ufbb2-\ufbc2\ufe00-\ufe0f\ufe13\ufe20-\ufe2f\ufe52\ufe55\ufeff\uff07\uff0e\uff1a\uff3e\uff40\uff70\uff9e-\uff9f\uffe3\ufff9-\ufffb\U000101fd\U000102e0\U00010376-\U0001037a\U00010780-\U00010785\U00010787-\U000107b0\U000107b2-\U000107ba\U00010a01-\U00010a03\U00010a05-\U00010a06\U00010a0c-\U00010a0f\U00010a38-\U00010a3a\U00010a3f\U00010ae5-\U00010ae6\U00010d24-\U00010d27\U00010d4e\U00010d69-\U00010d6d\U00010d6f\U00010eab-\U00010eac\U00010efc-\U00010eff\U00010f46-\U00010f50\U00010f82-\U00010f85\U00011001\U00011038-\U00011046\U00011070\U00011073-\U00011074\U0001107f-\U00011081\U000110b3-\U000110b6\U000110b9-\U000110ba\U000110bd\U000110c2\U000110cd\U00011100-\U00011102\U00011127-\U0001112b\U0001112d-\U00011134\U00011173\U00011180-\U00011181\U000111b6-\U000111be\U000111c9-\U000111cc\U000111cf\U0001122f-\U00011231\U00011234\U00011236-\U00011237\U0001123e\U00011241\U000112df\U000112e3-\U000112ea\U00011300-\U00011301\U0001133b-\U0001133c\U00011340\U00011366-\U0001136c\U00011370-\U00011374\U000113bb-\U000113c0\U000113ce\U000113d0\U000113d2\U000113e1-\U000113e2\U00011438-\U0001143f\U00011442-\U00011444\U00011446\U0001145e\U000114b3-\U000114b8\U000114ba\U000114bf-\U000114c0\U000114c2-\U000114c3\U000115b2-\U000115b5\U000115bc-\U000115bd\U000115bf-\U000115c0\U000115dc-\U000115dd\U00011633-\U0001163a\U0001163d\U0001163f-\U00011640\U000116ab\U000116ad\U000116b0-\U000116b5\U000116b7\U0001171d\U0001171f\U00011722-\U00011725\U00011727-\U0001172b\U0001182f-\U00011837\U00011839-\U0001183a\U0001193b-\U0001193c\U0001193e\U00011943\U000119d4-\U000119d7\U000119da-\U000119db\U000119e0\U00011a01-\U00011a0a\U00011a33-\U00011a38\U00011a3b-\U00011a3e\U00011a47\U00011a51-\U00011a56\U00011a59-\U00011a5b\U00011a8a-\U00011a96\U00011a98-\U00011a99\U00011c30-\U00011c36\U00011c38-\U00011c3d\U00011c3f\U00011c92-\U00011ca7\U00011caa-\U00011cb0\U00011cb2-\U00011cb3\U00011cb5-\U00011cb6\U00011d31-\U00011d36\U00011d3a\U00011d3c-\U00011d3d\U00011d3f-\U00011d45\U00011d47\U00011d90-\U00011d91\U00011d95\U00011d97\U00011ef3-\U00011ef4\U00011f00-\U00011f01\U00011f36-\U00011f3a\U00011f40\U00011f42\U00011f5a\U00013430-\U00013440\U00013447-\U00013455\U0001611e-\U00016129\U0001612d-\U0001612f\U00016af0-\U00016af4\U00016b30-\U00016b36\U00016b40-\U00016b43\U00016d40-\U00016d42\U00016d6b-\U00016d6c\U00016f4f\U00016f8f-\U00016f9f\U00016fe0-\U00016fe1\U00016fe3-\U00016fe4\U0001aff0-\U0001aff3\U0001aff5-\U0001affb\U0001affd-\U0001affe\U0001bc9d-\U0001bc9e\U0001bca0-\U0001bca3\U0001cf00-\U0001cf2d\U0001cf30-\U0001cf46\U0001d167-\U0001d169\U0001d173-\U0001d182\U0001d185-\U0001d18b\U0001d1aa-\U0001d1ad\U0001d242-\U0001d244\U0001da00-\U0001da36\U0001da3b-\U0001da6c\U0001da75\U0001da84\U0001da9b-\U0001da9f\U0001daa1-\U0001daaf\U0001e000-\U0001e006\U0001e008-\U0001e018\U0001e01b-\U0001e021\U0001e023-\U0001e024\U0001e026-\U0001e02a\U0001e030-\U0001e06d\U0001e08f\U0001e130-\U0001e13d\U0001e2ae\U0001e2ec-\U0001e2ef\U0001e4eb-\U0001e4ef\U0001e5ee-\U0001e5ef\U0001e8d0-\U0001e8d6\U0001e944-\U0001e94b\U0001f3fb-\U0001f3ff\U000e0001\U000e0020-\U000e007f\U000e0100-\U000e01ef';
  x text;
BEGIN
  -- ligatures oe et ae, NFD, retrait des marques combinantes
  x := regexp_replace(
         normalize(
           regexp_replace(
             regexp_replace(v, '[\u0153\u0152]', 'oe', 'g'),
             '[\u00e6\u00c6]', 'ae', 'g'),
           NFD),
         '[\u0300-\u036f]', '', 'g');
  -- sigma majuscule final : toLowerCase de JavaScript l'ecrit \u03c2 (precede d'une lettre,
  -- non suivi d'une lettre, caracteres neutres ignores), PostgreSQL lower() l'ecrit \u03c3.
  IF x ~ '\u03a3' THEN
    x := regexp_replace(
           x,
           '(?<=[' || lettres || '][' || neutres || ']*)\u03a3(?![' || neutres || ']*[' || lettres || '])',
           chr(962), 'g');
  END IF;
  -- minuscules, apostrophe typographique ramenee a l'apostrophe droite
  x := regexp_replace(lower(x), '\u2019', '''', 'g');

  RETURN coalesce(
    (SELECT btrim(
              string_agg(
                CASE WHEN m.longueur > 3 THEN regexp_replace(m.mot, '[sx]$', '') ELSE m.mot END,
                ' ' ORDER BY m.ordre),
              ' ')
       FROM (
         SELECT t.mot,
                t.ordre,
                -- longueur UTF-16 : un caractere hors plan de base (U+10000 et plus) compte pour 2
                2 * char_length(t.mot)
                  - char_length(regexp_replace(t.mot, '[\U00010000-\U0010ffff]', '', 'g')) AS longueur
         FROM unnest(
                regexp_split_to_array(
                  x,
                  '[\t\n\v\f\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]+'))
              WITH ORDINALITY AS t(mot, ordre)
       ) m),
    '');
END $$;

-- Verrou : pendant `migrate deploy`, l'ancien conteneur peut encore ecrire. SHARE bloque
-- les ecritures dans "ingredients" (les lectures continuent) de la precondition jusqu'a la
-- fin de la transaction implicite du script : un doublon cree entre la verification et
-- CREATE UNIQUE INDEX ferait echouer la migration (P3009). Les ecritures en attente
-- reprennent ensuite, et recoivent P2002 si elles creent un quasi-doublon.
LOCK TABLE "ingredients" IN SHARE MODE;

-- Precondition : aucun groupe (utilisateur, cle) en double.
DO $$
DECLARE
  nb integer;
  exemples text;
BEGIN
  SELECT count(*), string_agg(DISTINCT user_id, ', ')
    INTO nb, exemples
    FROM (
      SELECT user_id
        FROM "ingredients"
       GROUP BY user_id, public.ingredient_match_key("name")
      HAVING count(*) > 1
    ) d;
  IF nb > 0 THEN
    RAISE EXCEPTION 'Index ingredients_user_id_match_key_key impossible : % groupe(s) d''ingredients ne differant que par les accents, "oe", la casse ou un pluriel simple (utilisateurs : %). Fusionner ou renommer ces ingredients avant cette migration (plan valide, simulation et sauvegarde) ; voir le ticket #145.', nb, exemples;
  END IF;
END $$;

-- CreateIndex
CREATE UNIQUE INDEX "ingredients_user_id_match_key_key" ON "ingredients" ("user_id", public.ingredient_match_key("name"));
