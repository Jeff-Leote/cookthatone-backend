-- Unicite insensible a la casse du nom d'ingredient, par utilisateur (B#82).
--
-- Pourquoi : @@unique([userId, name]) est sensible a la casse, donc « farine » et
-- « Farine » pouvaient coexister. Le decorateur @Capitalize() normalise les nouvelles
-- saisies ; cet index garantit la regle au niveau base (y compris contre deux
-- requetes concurrentes). Le rattrapage des donnees existantes (#83) a ete execute
-- et verifie en production le 2026-12-20 : il ne reste aucun doublon lower(name).
--
-- Additive : un index n'affecte ni colonne ni ligne ; le code deja deploye l'ignore.
-- @@unique([userId, name]) reste en place dans schema.prisma. Une violation leve la
-- meme erreur Prisma (P2002) : la reponse 409 « Cet ingredient existe deja » est
-- inchangee.
--
-- Reversibilite : DROP INDEX "ingredients_user_id_lower_name_key";
-- (aucune donnee perdue).
--
-- Ajout manuel dans le SQL de la migration : Prisma ne modelise pas les index sur
-- expression (lower("name")) ; il n'apparait donc pas dans schema.prisma. Meme
-- convention que la contrainte d'exclusion GiST de shopping_lists
-- (20260808080402_shopping_list_date_range) : un commentaire dans le SQL et dans le
-- skill cookthatone-data-model.
--
-- Precondition : le conteneur lance `prisma migrate deploy` a chaque demarrage. Si
-- CREATE UNIQUE INDEX echouait sur un doublon, Prisma marquerait la migration en
-- echec et bloquerait le deploiement (erreur P3009, `prisma migrate resolve`). Le
-- bloc ci-dessous s'arrete avant, avec un message lisible : comptes et identifiants
-- d'utilisateurs seulement, jamais un nom d'ingredient dans les journaux.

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
       GROUP BY user_id, lower("name")
      HAVING count(*) > 1
    ) d;
  IF nb > 0 THEN
    RAISE EXCEPTION 'Index ingredients_user_id_lower_name_key impossible : % groupe(s) d''ingredients ne differant que par la casse (utilisateurs : %). Lancer le rattrapage #83 (scripts/rattrapage) avant cette migration.', nb, exemples;
  END IF;
END $$;

-- CreateIndex
CREATE UNIQUE INDEX "ingredients_user_id_lower_name_key" ON "ingredients" ("user_id", lower("name"));
