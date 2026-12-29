import type { CorsOptions } from '@nestjs/common/interfaces/external/cors-options.interface';

export const DEFAULT_CORS_ORIGIN = 'http://localhost:3001';

// `Retry-After` n'est pas lisible par le navigateur sur une autre origine tant
// qu'il n'est pas exposé : sans cela, l'interface ne peut pas lire le délai
// conseillé sur les 429 et 503.
export const CORS_EXPOSED_HEADERS = ['Retry-After'];

// Configuration unique pour `main.ts` et les tests e2e, afin que ceux-ci
// vérifient la vraie configuration. `rawOrigins` : liste séparée par des virgules.
export function corsOptions(
  rawOrigins: string | undefined = process.env.CORS_ORIGIN,
): CorsOptions {
  return {
    origin: rawOrigins?.split(',') ?? [DEFAULT_CORS_ORIGIN],
    exposedHeaders: CORS_EXPOSED_HEADERS,
  };
}
