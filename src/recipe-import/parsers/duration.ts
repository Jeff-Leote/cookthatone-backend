const AMOUNT = String.raw`(\d+(?:[.,]\d+)?)`;
// Semaines, jours, heures, minutes, secondes : les années et les mois n'ont pas
// de durée fixe et n'ont pas de sens pour une recette.
const ISO_DURATION = new RegExp(
  `^P(?:${AMOUNT}W)?(?:${AMOUNT}D)?(?:T(?:${AMOUNT}H)?(?:${AMOUNT}M)?(?:${AMOUNT}S)?)?$`,
  'i',
);
const MAX_MINUTES = 60 * 24 * 30;

function toNumber(value: string | undefined): number {
  return value === undefined ? 0 : Number(value.replace(',', '.'));
}

/**
 * Convertit une durée ISO 8601 (« PT1H30M », « P0DT45M ») en minutes entières.
 * Toute valeur invalide, absente ou hors d'une durée plausible donne `undefined`.
 */
export function parseIsoDurationMinutes(value: unknown): number | undefined {
  if (typeof value !== 'string') return undefined;
  const text = value.trim();
  if (text.length > 40 || text.toUpperCase().endsWith('T')) return undefined;
  const match = ISO_DURATION.exec(text);
  if (!match || match.slice(1).every((part) => part === undefined)) {
    return undefined;
  }
  const [, weeks, days, hours, minutes, seconds] = match;
  const total =
    toNumber(weeks) * 7 * 24 * 60 +
    toNumber(days) * 24 * 60 +
    toNumber(hours) * 60 +
    toNumber(minutes) +
    toNumber(seconds) / 60;
  const rounded = Math.round(total);
  return Number.isFinite(rounded) && rounded <= MAX_MINUTES
    ? rounded
    : undefined;
}
