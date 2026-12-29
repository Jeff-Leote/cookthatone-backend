import { ServiceUnavailableException } from '@nestjs/common';
import { BUSY_RETRY_AFTER_SECONDS } from '../recipe-import.constants';
import { IMPORT_MESSAGES } from '../recipe-import.messages';

/** 503 « occupé » : le filtre associé y ajoute l'en-tête `Retry-After`. */
export class ImportBusyException extends ServiceUnavailableException {
  readonly retryAfterSeconds = BUSY_RETRY_AFTER_SECONDS;

  constructor() {
    super(IMPORT_MESSAGES.busy);
  }
}
