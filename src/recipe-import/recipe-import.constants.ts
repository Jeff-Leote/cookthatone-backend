export const DAILY_IMPORT_LIMIT = 10;
export const MAX_CONCURRENT_IMPORTS = 3;
/** Compteur distinct de celui de l'aperçu : une transaction occupe une connexion du pool. */
export const MAX_CONCURRENT_CONFIRMS = 3;
export const BUSY_RETRY_AFTER_SECONDS = 2;
export const QUOTA_TIME_ZONE = 'Europe/Paris';
/** Marge après minuit (heure de Paris) : la clé contient déjà le jour, elle ne sert qu'à se purger. */
export const QUOTA_TTL_MARGIN_SECONDS = 3600;
export const REDIS_TIMEOUT_MS = 2000;

export const MAX_INGREDIENTS = 100;
/** Lignes de `recipeIngredient` examinées, lisibles ou non. */
export const MAX_INGREDIENT_LINES = 300;
export const MAX_STEPS = 100;
/** Plafond d'une quantité, ligne seule ou total après fusion de lignes. */
export const MAX_QUANTITY = 1_000_000;

// Les bornes de titre, de description, d'étape et de nom d'ingrédient sont
// partagées avec la saisie manuelle : elles vivent dans `common/limits`.
export {
  MAX_DESCRIPTION_LENGTH,
  MAX_INGREDIENT_NAME_LENGTH,
  MAX_STEP_LENGTH,
  MAX_TITLE_LENGTH,
} from '../common/limits';
export const MAX_INGREDIENT_RAW_LENGTH = 300;
