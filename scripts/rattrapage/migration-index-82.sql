-- ============================================================================
-- BROUILLON de migration Prisma pour la seconde moitié de B#82.
-- NE PAS copier dans prisma/migrations/ avant que le rattrapage (#130, #83) soit
-- exécuté en production ET vérifié (verifier.sql vert sur la base de production).
--
-- Contenu prévu de prisma/migrations/<horodatage>_ingredient_unique_lower_name/migration.sql
-- (nom explicite proposé : ingredient_unique_lower_name).
--
-- Pourquoi l'ordre compte : le conteneur de Render lance `prisma migrate deploy` à
-- CHAQUE démarrage, et tout ce qui est fusionné sur main se déploie. Si l'index est posé
-- alors qu'il reste deux ingrédients d'un même utilisateur qui ne diffèrent que par la
-- casse, CREATE UNIQUE INDEX échoue ; Prisma marque alors la migration « en échec »
-- (_prisma_migrations, finished_at vide) et refuse toute migration suivante tant qu'elle
-- n'est pas résolue à la main (erreur P3009 : `prisma migrate resolve`). Le conteneur ne
-- démarre pas, et le déploiement est bloqué.
--
-- Effet sur le code : aucun. @@unique([userId, name]) reste en place (sensible à la casse) ;
-- l'index ajouté est plus strict. Une violation lève la même erreur Prisma (P2002) : la
-- réponse 409 « Cet ingrédient existe déjà » est inchangée.
--
-- Réversibilité : DROP INDEX "ingredients_user_id_lower_name_key"; (aucune donnée perdue).
-- Additive : un index n'affecte aucune colonne ni ligne ; le code déjà déployé l'ignore.
--
-- Ajout manuel dans le SQL de la migration : Prisma ne modélise pas les index sur
-- expression (lower(name)) ; il n'apparaît donc pas dans schema.prisma, comme la
-- contrainte d'exclusion GiST de shopping_lists (même convention : commentaire dans le SQL).
-- ============================================================================

-- Précondition : s'arrêter avec un message lisible (comptes et identifiants seulement,
-- jamais un nom d'ingrédient dans les journaux de déploiement) s'il reste un doublon.
DO $$
DECLARE
  nb integer;
  exemples text;
BEGIN
  SELECT count(*), string_agg(DISTINCT user_id, ', ')
    INTO nb, exemples
    FROM (SELECT user_id FROM "ingredients" GROUP BY user_id, lower("name") HAVING count(*) > 1) d;
  IF nb > 0 THEN
    RAISE EXCEPTION 'Index ingredients_user_id_lower_name_key impossible : % groupe(s) d''ingrédients ne différant que par la casse (utilisateurs : %). Lancer le rattrapage #83 (scripts/rattrapage) avant cette migration.', nb, exemples;
  END IF;
END $$;

-- Unicité insensible à la casse du nom d'ingrédient, par utilisateur.
CREATE UNIQUE INDEX "ingredients_user_id_lower_name_key" ON "ingredients" ("user_id", lower("name"));
