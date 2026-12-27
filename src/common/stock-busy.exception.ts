import {
  HttpException,
  HttpStatus,
  ServiceUnavailableException,
} from '@nestjs/common';
import { STOCK_BUSY_MESSAGE, STOCK_QUEUE_FULL_MESSAGE } from './messages';

// Délai conseillé avant de réessayer (en-tête `Retry-After`, ajouté par le
// filtre associé).
export const STOCK_RETRY_AFTER_SECONDS = 2;

// 503 : l'écriture n'a pas pu démarrer ou finir à temps (attente d'un verrou,
// transaction expirée). Rien n'est enregistré.
export class StockBusyException extends ServiceUnavailableException {
  readonly retryAfterSeconds = STOCK_RETRY_AFTER_SECONDS;

  constructor() {
    super(STOCK_BUSY_MESSAGE);
  }
}

// 429 : cet utilisateur a déjà trop d'écritures de stock en cours ou en file ;
// refus immédiat, avant toute transaction.
export class StockQueueFullException extends HttpException {
  readonly retryAfterSeconds = STOCK_RETRY_AFTER_SECONDS;

  constructor() {
    super(
      {
        statusCode: HttpStatus.TOO_MANY_REQUESTS,
        message: STOCK_QUEUE_FULL_MESSAGE,
        error: 'Too Many Requests',
      },
      HttpStatus.TOO_MANY_REQUESTS,
    );
  }
}
