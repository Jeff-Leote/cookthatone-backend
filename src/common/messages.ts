export const ACCESS_DENIED_MESSAGE = "Tu n'as pas accès à cette ressource";

// Deux demandes se sont croisées sur la même ressource : la base en a refusé
// une (conflit d'écriture ou interblocage). Rien n'a été modifié, on peut réessayer.
export const CONCURRENT_OPERATION_MESSAGE =
  'Une autre opération est en cours sur cet élément, réessaie dans un instant';

// Le serveur n'a pas pu obtenir le droit d'écrire dans le stock à temps (attente
// d'un verrou trop longue, base saturée) : rien n'a été modifié, on peut réessayer.
export const STOCK_BUSY_MESSAGE =
  'Le serveur est occupé, réessaie dans un instant';

// Trop d'opérations de stock d'un même utilisateur sont déjà en cours ou en file.
export const STOCK_QUEUE_FULL_MESSAGE =
  "Trop d'opérations de stock sont en cours, réessaie dans un instant";

// Un même visiteur a dépassé une limite de débit (globale ou propre à une route
// sensible). Pas de durée annoncée : elle varie selon la limite (1 ou 15 minutes),
// l'en-tête `Retry-After` donne le délai exact.
export const RATE_LIMIT_MESSAGE =
  'Trop de requêtes en peu de temps : réessaie dans un moment';
