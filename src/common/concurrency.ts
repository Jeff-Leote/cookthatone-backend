import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { CONCURRENT_OPERATION_MESSAGE } from './messages';
import { StockBusyException } from './stock-busy.exception';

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

// Délai d'attente maximal d'un verrou (celui de l'entrée ou de la liste, de
// l'utilisateur, d'une ligne de stock) dans une transaction d'écriture de stock :
// plus court que les 5 s de la transaction interactive de Prisma, pour que
// l'échec soit une erreur de verrou propre et non une transaction expirée.
export const STOCK_LOCK_TIMEOUT = '3s';
// SQLSTATE d'un verrou non obtenu dans le délai (`lock_timeout`).
const LOCK_NOT_AVAILABLE = '55P03';
// Erreur Prisma d'une requête brute : la cause de l'adaptateur est dans `meta`.
const RAW_QUERY_FAILED = 'P2010';
// Transaction expirée ou connexion du pool non obtenue à temps.
const TRANSACTION_API_ERROR = 'P2028';

function rawQueryDriverCode(error: unknown): string | undefined {
  if (
    !(error instanceof Prisma.PrismaClientKnownRequestError) ||
    error.code !== RAW_QUERY_FAILED
  ) {
    return undefined;
  }
  const failure = (error.meta as { driverAdapterError?: unknown } | undefined)
    ?.driverAdapterError;
  if (typeof failure !== 'object' || failure === null) {
    return undefined;
  }
  const cause = (failure as { cause?: unknown }).cause;
  if (typeof cause !== 'object' || cause === null) {
    return undefined;
  }
  const code = (cause as { originalCode?: unknown }).originalCode;
  return typeof code === 'string' ? code : undefined;
}

// Vrai quand une écriture de stock n'a pas pu obtenir un verrou ou une connexion
// à temps : verrou non obtenu dans le délai (55P03, remonté par l'adaptateur
// sans code Prisma, ou dans `meta` d'un P2010 pour une requête brute) ou
// transaction expirée (P2028). Rien n'a été enregistré. Réservé aux routes qui
// écrivent dans le stock : `isTransactionConflict` ne le reconnaît pas.
export function isLockWaitTimeout(error: unknown): boolean {
  if (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === TRANSACTION_API_ERROR
  ) {
    return true;
  }
  return (
    driverErrorCode(error) === LOCK_NOT_AVAILABLE ||
    rawQueryDriverCode(error) === LOCK_NOT_AVAILABLE
  );
}

// À mettre en tête de chaque transaction d'écriture de stock, avant tout
// verrou. Équivalent de `SET LOCAL lock_timeout` (`set_config` avec `true` borne
// le réglage à la transaction, et accepte un paramètre lié).
export async function limitLockWait(
  tx: Prisma.TransactionClient,
): Promise<void> {
  await tx.$queryRaw`SELECT set_config('lock_timeout', ${STOCK_LOCK_TIMEOUT}, true)::text`;
}

// Pour les transactions d'écriture de stock : attente trop longue en 503, autre
// conflit de concurrence en 409, toute autre erreur relancée telle quelle.
export function rethrowStockWriteFailure(error: unknown): never {
  if (isLockWaitTimeout(error)) {
    throw new StockBusyException();
  }
  return rethrowConcurrencyConflict(error);
}

// Variante qui laisse les autres erreurs intactes (elles ont leur propre
// traduction, ex. ingrédient supprimé en 404).
export function rethrowLockWaitTimeout(error: unknown): never {
  if (isLockWaitTimeout(error)) {
    throw new StockBusyException();
  }
  throw error;
}

// Préfixe de la clé du verrou : le même texte pour tous les écrivains du stock,
// distinct de toute autre clé consultative éventuelle de la base.
const STOCK_LOCK_KEY_PREFIX = 'stock-utilisateur:';

// Texte dont la base tire la clé numérique du verrou (exposé pour les tests,
// qui observent les verrous en attente).
export function userStockLockKey(userId: string): string {
  return `${STOCK_LOCK_KEY_PREFIX}${userId}`;
}

// Sérialise les écritures de stock d'un même utilisateur. À appeler au début de
// chaque transaction qui lit puis modifie une ligne de stock, une fois pris le
// verrou propre à l'opération (entrée de calendrier ou liste de courses) et
// avant de toucher aux lignes de stock : ordre unique entrée ou liste,
// utilisateur, puis lignes de stock triées (voir `compareIds`).
//
// Verrou consultatif de transaction : libéré par la base au commit ou au
// rollback (jamais de verrou resté pris), sans écriture ni ligne verrouillée
// dans une table. La clé est dérivée de l'identifiant de l'utilisateur et passée
// en paramètre lié, donc deux utilisateurs ne se bloquent pas. Le `::text` est
// nécessaire : Prisma ne sait pas lire le type `void` rendu par la fonction.
export async function lockUserStock(
  tx: Prisma.TransactionClient,
  userId: string,
): Promise<void> {
  const key = userStockLockKey(userId);
  await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))::text`;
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
