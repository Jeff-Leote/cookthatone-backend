import type { NestExpressApplication } from '@nestjs/platform-express';
import * as express from 'express';

export const DEFAULT_JSON_LIMIT = '10kb';
// Un brouillon d'import relu (une quarantaine d'étapes détaillées) dépasse 10 Ko.
export const IMPORT_CONFIRM_PATH = '/recipes/import/confirm';
export const IMPORT_CONFIRM_JSON_LIMIT = '64kb';

// Le parseur propre à la route doit passer AVANT le parseur global : le premier
// qui lit le corps le marque comme lu, le second l'ignore ensuite. Le corps est
// lu avant l'authentification : la limite élargie reste donc étroite (un seul
// chemin) et bien inférieure à la taille maximale d'un brouillon validé.
export function configureBodyParsers(
  app: Pick<NestExpressApplication, 'use'>,
): void {
  app.use(
    IMPORT_CONFIRM_PATH,
    express.json({ limit: IMPORT_CONFIRM_JSON_LIMIT }),
  );
  app.use(express.json({ limit: DEFAULT_JSON_LIMIT }));
}
