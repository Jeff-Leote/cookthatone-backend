# Rattrapage de données (#130, #83)

Scripts SQL (psql) qui corrigent les données déjà enregistrées : entités HTML dans les textes (#130), majuscule initiale et espaces (#83), fusion des doublons d'ingrédients (#83). Ils ne contiennent aucune donnée d'utilisateur : les identifiants de fusion se passent dans un fichier CSV qui reste **hors du dépôt**.

## Ordre d'exécution

1. `capturer-totaux.sql` : photographie des quantités avant (sortie CSV, hors dépôt).
2. `130-decoder-les-entites.sql`
3. `83-majuscules-et-espaces.sql`
4. `83-convertir-unite-ingredient.sql` (facultatif, un ingrédient à la fois : `-v ingredient=<id> -v de=PIECE -v vers=CL -v facteur=<n>`)
5. `83-fusion-des-doublons.sql` (`-v decisions=1 -v lignes_non_sommables=garder_gardien`, CSV `type,id1,id2,nom_final` sur l'entrée standard)
6. `verifier.sql` (`-v reference=1 -v ecarts_attendus=<N>`, photographie sur l'entrée standard)

Chaque script est une transaction. `-v mode=simulation` (défaut) annule tout à la fin ; `-v mode=reel` valide. Toujours faire une simulation sur une copie restaurée (`docs/SAUVEGARDES.md`) avant la production.

`executer-production.ps1` enchaîne sauvegarde, photographie, scripts en mode réel et vérification, avec une saisie masquée de la chaîne de connexion et une confirmation avant toute modification.

## Migration d'index de #82

`migration-index-82.sql` est un brouillon : il ne doit devenir une migration Prisma qu'une fois le rattrapage exécuté et vérifié en production, sinon `prisma migrate deploy` échoue au démarrage du conteneur.
