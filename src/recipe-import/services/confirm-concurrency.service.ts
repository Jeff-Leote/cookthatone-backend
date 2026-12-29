import { Injectable } from '@nestjs/common';
import { MAX_CONCURRENT_CONFIRMS } from '../recipe-import.constants';
import { ImportConcurrencyService } from './import-concurrency.service';

/**
 * Plafond de confirmations simultanées, compté à part de celui de l'aperçu :
 * chaque confirmation garde une connexion du pool de la base pendant sa
 * transaction, et le pool est petit sur l'offre gratuite.
 */
@Injectable()
export class ConfirmConcurrencyService extends ImportConcurrencyService {
  protected override readonly maxActive: number = MAX_CONCURRENT_CONFIRMS;
}
