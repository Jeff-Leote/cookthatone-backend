// Longueurs maximales des textes libres : une seule valeur fait foi pour la
// saisie manuelle (création et modification) et pour l'import de recette.
export const MAX_TITLE_LENGTH = 200;
export const MAX_DESCRIPTION_LENGTH = 2000;
export const MAX_STEP_LENGTH = 2000;
export const MAX_INGREDIENT_NAME_LENGTH = 120;

// Nombre maximal de lignes d'une recette : même plafond pour la saisie manuelle
// (création, remplacement des étapes) et pour l'import, afin de borner les
// contrôles et les écritures d'une seule requête.
export const MAX_INGREDIENTS = 100;
export const MAX_STEPS = 100;

// Message unique du plafond de lignes d'ingrédients : saisie en une fois (DTO) et
// ajout d'une ligne à une recette existante (service) répondent la même phrase.
export const MAX_INGREDIENTS_MESSAGE = `La recette ne peut pas avoir plus de ${MAX_INGREDIENTS} ingrédients`;
