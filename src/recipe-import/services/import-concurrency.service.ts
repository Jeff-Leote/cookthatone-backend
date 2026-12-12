import { Injectable } from '@nestjs/common';
import { MAX_CONCURRENT_IMPORTS } from '../recipe-import.constants';

/**
 * Plafond d'imports simultanés sur le serveur. La résolution DNS partage le
 * pool de threads de Node avec d'autres tâches (bcrypt) : trop de téléchargements
 * en parallèle ralentiraient la connexion des utilisateurs.
 */
@Injectable()
export class ImportConcurrencyService {
  private active = 0;

  /** Renvoie la fonction de libération, ou `null` quand le plafond est atteint. */
  tryAcquire(): (() => void) | null {
    if (this.active >= MAX_CONCURRENT_IMPORTS) return null;
    this.active++;
    let released = false;
    return () => {
      // Idempotent : un second appel ne libère pas la place d'un autre import.
      if (released) return;
      released = true;
      this.active--;
    };
  }
}
