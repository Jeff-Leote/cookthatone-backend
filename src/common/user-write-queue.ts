import { Injectable } from '@nestjs/common';
import { StockQueueFullException } from './stock-busy.exception';

// Opérations en attente, en plus de celle qui s'exécute.
export const MAX_WAITING_WRITES_PER_USER = 4;

interface UserQueue {
  running: boolean;
  waiting: (() => void)[];
}

// Plafond de concurrence des écritures de stock, par utilisateur et par
// instance du serveur : une opération à la fois, une file bornée derrière. Placé
// avant l'ouverture de la transaction, il évite qu'un utilisateur qui multiplie
// les demandes garde les connexions du pool en attente du verrou de la base.
// Au-delà de la file, le refus est immédiat (`StockQueueFullException`).
//
// Ce n'est qu'une protection de charge : la correction repose sur le verrou de
// la base (`lockUserStock`), seul valable entre plusieurs instances ou pour un
// accès qui ne passe pas par cette file.
@Injectable()
export class UserWriteQueue {
  // Une entrée par utilisateur ayant une opération en cours, retirée dès qu'il
  // n'y en a plus : la taille de la table suit l'activité, jamais l'historique.
  private readonly queues = new Map<string, UserQueue>();

  async run<T>(userId: string, task: () => Promise<T>): Promise<T> {
    const queue = this.queues.get(userId) ?? this.open(userId);
    if (queue.running) {
      if (queue.waiting.length >= MAX_WAITING_WRITES_PER_USER) {
        throw new StockQueueFullException();
      }
      // La place est transmise telle quelle par `release` : `running` reste vrai.
      await new Promise<void>((resolve) => queue.waiting.push(resolve));
    } else {
      queue.running = true;
    }

    try {
      return await task();
    } finally {
      this.release(userId, queue);
    }
  }

  private open(userId: string): UserQueue {
    const queue: UserQueue = { running: false, waiting: [] };
    this.queues.set(userId, queue);
    return queue;
  }

  private release(userId: string, queue: UserQueue): void {
    const next = queue.waiting.shift();
    if (next) {
      next();
      return;
    }
    queue.running = false;
    this.queues.delete(userId);
  }

  // Pour les tests : nombre d'utilisateurs ayant une entrée.
  get trackedUsers(): number {
    return this.queues.size;
  }
}
