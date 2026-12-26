import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CONCURRENT_OPERATION_MESSAGE } from './messages';

// Conflit d'écriture signalé par Prisma (SQLSTATE 40001 traduit par l'adaptateur).
const TRANSACTION_CONFLICT = 'P2034';
// Ligne à modifier ou à supprimer disparue entre sa lecture et son écriture.
const RECORD_NOT_FOUND = 'P2025';
// Un interblocage PostgreSQL (SQLSTATE 40P01) n'est pas traduit en code Prisma :
// l'adaptateur `pg` le remonte tel quel, dans une `DriverAdapterError` sans code
// dont la cause porte le code d'origine. Vérifié sur une vraie base.
const DRIVER_ERROR_NAME = 'DriverAdapterError';
const DEADLOCK_DETECTED = '40P01';
const SERIALIZATION_FAILURE = '40001';

function driverErrorCode(error: unknown): string | undefined {
  if (!(error instanceof Error) || error.name !== DRIVER_ERROR_NAME) {
    return undefined;
  }
  const cause: unknown = (error as { cause?: unknown }).cause;
  if (typeof cause !== 'object' || cause === null) {
    return undefined;
  }
  const code = (cause as { originalCode?: unknown }).originalCode;
  return typeof code === 'string' ? code : undefined;
}

// Vrai quand la base a annulé la transaction à cause d'une autre demande
// simultanée (conflit d'écriture, interblocage) ou quand une ligne lue plus tôt
// a disparu : rien n'a été enregistré et rejouer la demande est sans danger.
export function isTransactionConflict(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    return (
      error.code === TRANSACTION_CONFLICT || error.code === RECORD_NOT_FOUND
    );
  }
  const code = driverErrorCode(error);
  return code === DEADLOCK_DETECTED || code === SERIALIZATION_FAILURE;
}

// À brancher en `.catch()` d'une transaction : un conflit de concurrence devient
// une réponse 409 propre, toute autre erreur est relancée telle quelle.
export function rethrowConcurrencyConflict(error: unknown): never {
  if (isTransactionConflict(error)) {
    throw new ConflictException(CONCURRENT_OPERATION_MESSAGE);
  }
  throw error;
}

// Ordre unique dans lequel toutes les transactions parcourent les lignes de
// stock d'un utilisateur (par identifiant d'ingrédient) : deux transactions qui
// partagent des ingrédients les verrouillent dans le même ordre, donc sans
// interblocage. Comparaison d'octets, indépendante de la langue.
export function compareIds(a: string, b: string): number {
  if (a < b) {
    return -1;
  }
  return a > b ? 1 : 0;
}
