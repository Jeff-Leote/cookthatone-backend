export const IMPORT_MESSAGES = {
  quotaExceeded:
    'Tu as atteint la limite de 10 imports de recettes par jour. Réessaie demain.',
  busy: 'Le service est occupé, réessaie dans un instant',
  unavailable: 'Le service est momentanément indisponible, réessaie plus tard',
  urlInvalid: "Cette adresse n'est pas valide",
  urlNotAllowed: "Cette adresse n'est pas autorisée",
  unsupportedContent: 'Cette adresse ne mène pas à une page web exploitable',
  tooLarge: 'La page est trop volumineuse pour être importée',
  timeout: 'Le site a mis trop de temps à répondre',
  fetchFailed: 'Impossible de récupérer la page à cette adresse',
  noRecipe: 'Cette page ne contient pas de recette exploitable',
  unexpected: "Une erreur est survenue pendant l'import de la recette",
  confirmConflict:
    "Un ingrédient de cette recette vient d'être créé par une autre demande : réessaie dans un instant",
  confirmUnexpected:
    "Une erreur est survenue pendant l'enregistrement de la recette",
  duplicateStepOrder:
    'Deux étapes portent le même numéro : numérote-les sans doublon',
} as const;

export const totalQuantityMessage = (ingredientName: string) =>
  `La quantité totale de « ${ingredientName} » n'est pas valide`;
