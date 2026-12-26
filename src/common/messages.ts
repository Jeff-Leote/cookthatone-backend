export const ACCESS_DENIED_MESSAGE = "Tu n'as pas accès à cette ressource";

// Deux demandes se sont croisées sur la même ressource : la base en a refusé
// une (conflit d'écriture ou interblocage). Rien n'a été modifié, on peut réessayer.
export const CONCURRENT_OPERATION_MESSAGE =
  'Une autre opération est en cours sur cet élément, réessaie dans un instant';
