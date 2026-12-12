export const DAILY_IMPORT_LIMIT = 10;
export const MAX_CONCURRENT_IMPORTS = 3;
export const BUSY_RETRY_AFTER_SECONDS = 2;
export const QUOTA_TIME_ZONE = 'Europe/Paris';
/** Marge après minuit (heure de Paris) : la clé contient déjà le jour, elle ne sert qu'à se purger. */
export const QUOTA_TTL_MARGIN_SECONDS = 3600;
export const REDIS_TIMEOUT_MS = 2000;

export const MAX_INGREDIENTS = 100;
/** Lignes de `recipeIngredient` examinées, lisibles ou non. */
export const MAX_INGREDIENT_LINES = 300;
export const MAX_STEPS = 100;

export const MAX_TITLE_LENGTH = 200;
export const MAX_DESCRIPTION_LENGTH = 2000;
export const MAX_STEP_LENGTH = 2000;
export const MAX_INGREDIENT_NAME_LENGTH = 120;
export const MAX_INGREDIENT_RAW_LENGTH = 300;
