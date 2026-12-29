import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  compareIds,
  isLockWaitTimeout,
  isTransactionConflict,
  limitLockWait,
  lockUserStock,
  rethrowLockWaitTimeout,
  rethrowStockWriteFailure,
  STOCK_LOCK_TIMEOUT,
  rethrowConcurrencyConflict,
} from './concurrency';
import { CONCURRENT_OPERATION_MESSAGE, STOCK_BUSY_MESSAGE } from './messages';
import { StockBusyException } from './stock-busy.exception';

const prismaError = (code: string) =>
  new Prisma.PrismaClientKnownRequestError('erreur', {
    code,
    clientVersion: '7.8.0',
  });

// Forme observée sur une vraie base : un interblocage n'a pas de code Prisma,
// l'adaptateur remonte une `DriverAdapterError` dont la cause porte le code.
const driverError = (originalCode: unknown, name = 'DriverAdapterError') =>
  Object.assign(new Error('deadlock detected'), {
    name,
    cause: { originalCode, kind: 'postgres' },
  });

describe('concurrency', () => {
  it('reconnaît les conflits de transaction et les lignes disparues', () => {
    expect(isTransactionConflict(prismaError('P2034'))).toBe(true);
    expect(isTransactionConflict(prismaError('P2025'))).toBe(true);
    expect(isTransactionConflict(prismaError('P2002'))).toBe(false);
    expect(isTransactionConflict(prismaError('P2003'))).toBe(false);
    expect(isTransactionConflict(new Error('P2034'))).toBe(false);
    expect(isTransactionConflict(undefined)).toBe(false);
  });

  it("reconnaît un interblocage PostgreSQL remonté par l'adaptateur (40P01, sans code Prisma)", () => {
    expect(isTransactionConflict(driverError('40P01'))).toBe(true);
    expect(isTransactionConflict(driverError('40001'))).toBe(true);
  });

  it("ignore les autres erreurs de l'adaptateur et les causes mal formées", () => {
    expect(isTransactionConflict(driverError('23505'))).toBe(false);
    expect(isTransactionConflict(driverError(undefined))).toBe(false);
    expect(isTransactionConflict(driverError(40001))).toBe(false);
    expect(isTransactionConflict(driverError('40P01', 'Error'))).toBe(false);
    expect(
      isTransactionConflict(
        Object.assign(new Error('x'), { name: 'DriverAdapterError' }),
      ),
    ).toBe(false);
    expect(
      isTransactionConflict(
        Object.assign(new Error('x'), {
          name: 'DriverAdapterError',
          cause: null,
        }),
      ),
    ).toBe(false);
  });

  it('transforme un conflit en 409 avec le message commun', () => {
    expect(() => rethrowConcurrencyConflict(prismaError('P2034'))).toThrow(
      new ConflictException(CONCURRENT_OPERATION_MESSAGE),
    );
    expect(() => rethrowConcurrencyConflict(driverError('40P01'))).toThrow(
      new ConflictException(CONCURRENT_OPERATION_MESSAGE),
    );
  });

  it('relance toute autre erreur telle quelle', () => {
    const other = prismaError('P2003');
    expect(() => rethrowConcurrencyConflict(other)).toThrow(other);
    expect(() => rethrowConcurrencyConflict('texte')).toThrow();
  });

  it('compareIds trie par identifiant croissant, de façon stable et sans dépendre de la langue', () => {
    const ids = ['b-2', 'a-9', 'B-1', 'a-10', 'a-9'];
    expect([...ids].sort(compareIds)).toEqual([
      'B-1',
      'a-10',
      'a-9',
      'a-9',
      'b-2',
    ]);
    expect(compareIds('x', 'x')).toBe(0);
  });

  describe('lockUserStock', () => {
    // Le client de transaction n'a ici que l'appel utile : la requête est un
    // gabarit étiqueté, donc ses parties fixes et ses valeurs arrivent séparées.
    const makeTx = () => {
      const queryRaw = jest.fn().mockResolvedValue([]);
      return {
        queryRaw,
        tx: { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient,
      };
    };
    const call = (queryRaw: jest.Mock, index = 0) =>
      queryRaw.mock.calls[index] as [string[], ...unknown[]];

    it('prend un verrou consultatif de transaction', async () => {
      const { tx, queryRaw } = makeTx();

      await lockUserStock(tx, 'user-1');

      expect(queryRaw).toHaveBeenCalledTimes(1);
      const [parts] = call(queryRaw);
      expect(parts.join('?')).toContain('pg_advisory_xact_lock(');
    });

    it('passe la clé en paramètre lié, jamais concaténée à la requête', async () => {
      const { tx, queryRaw } = makeTx();
      const hostile = "u'); SELECT 1; --";

      await lockUserStock(tx, hostile);

      const [parts, ...values] = call(queryRaw);
      expect(values).toHaveLength(1);
      expect(String(values[0])).toContain(hostile);
      expect(parts.join('?')).not.toContain(hostile);
    });

    it("dérive la clé de l'utilisateur : la même pour lui, différente pour un autre", async () => {
      const { tx, queryRaw } = makeTx();

      await lockUserStock(tx, 'user-1');
      await lockUserStock(tx, 'user-1');
      await lockUserStock(tx, 'user-2');

      const keys = [0, 1, 2].map((index) => call(queryRaw, index)[1]);
      expect(keys[0]).toBe(keys[1]);
      expect(keys[0]).not.toBe(keys[2]);
    });

    it("laisse remonter l'erreur de la base (interblocage, conflit)", async () => {
      const { tx, queryRaw } = makeTx();
      const failure = driverError('40P01');
      queryRaw.mockRejectedValue(failure);

      await expect(lockUserStock(tx, 'user-1')).rejects.toBe(failure);
    });
  });

  // Formes observées sur une vraie base : un verrou non obtenu dans le délai
  // (55P03) remonte en `DriverAdapterError` pour une requête de modèle, et en
  // `P2010` (requête brute) avec la cause dans `meta` pour le verrou lui-même.
  const rawLockTimeout = (originalCode = '55P03') =>
    new Prisma.PrismaClientKnownRequestError('Raw query failed', {
      code: 'P2010',
      clientVersion: '7.8.0',
      meta: {
        driverAdapterError: {
          name: 'DriverAdapterError',
          cause: { originalCode, kind: 'postgres' },
        },
      },
    });

  describe('attente de verrou trop longue (#142)', () => {
    it('reconnaît un verrou non obtenu dans le délai, sous ses trois formes', () => {
      expect(isLockWaitTimeout(driverError('55P03'))).toBe(true);
      expect(isLockWaitTimeout(rawLockTimeout())).toBe(true);
      expect(isLockWaitTimeout(prismaError('P2028'))).toBe(true);
    });

    it('ignore les autres erreurs, dont les conflits déjà traduits en 409', () => {
      expect(isLockWaitTimeout(driverError('40P01'))).toBe(false);
      expect(isLockWaitTimeout(rawLockTimeout('23505'))).toBe(false);
      expect(isLockWaitTimeout(prismaError('P2034'))).toBe(false);
      expect(isLockWaitTimeout(prismaError('P2025'))).toBe(false);
      expect(isLockWaitTimeout(prismaError('P2010'))).toBe(false);
      expect(isLockWaitTimeout(new Error('55P03'))).toBe(false);
      expect(isLockWaitTimeout(undefined)).toBe(false);
    });

    it('ne change pas isTransactionConflict, utilisé ailleurs', () => {
      expect(isTransactionConflict(driverError('55P03'))).toBe(false);
      expect(isTransactionConflict(rawLockTimeout())).toBe(false);
      expect(isTransactionConflict(prismaError('P2028'))).toBe(false);
    });

    it('rethrowStockWriteFailure : attente trop longue en 503, conflit en 409, le reste tel quel', () => {
      expect(() => rethrowStockWriteFailure(driverError('55P03'))).toThrow(
        new StockBusyException(),
      );
      expect(() => rethrowStockWriteFailure(rawLockTimeout())).toThrow(
        STOCK_BUSY_MESSAGE,
      );
      expect(() => rethrowStockWriteFailure(prismaError('P2028'))).toThrow(
        StockBusyException,
      );
      expect(() => rethrowStockWriteFailure(driverError('40P01'))).toThrow(
        new ConflictException(CONCURRENT_OPERATION_MESSAGE),
      );
      expect(() => rethrowStockWriteFailure(prismaError('P2025'))).toThrow(
        ConflictException,
      );
      const other = prismaError('P2003');
      expect(() => rethrowStockWriteFailure(other)).toThrow(other);
    });

    it('rethrowLockWaitTimeout : 503 pour l’attente trop longue, toute autre erreur intacte (même un conflit)', () => {
      expect(() => rethrowLockWaitTimeout(driverError('55P03'))).toThrow(
        StockBusyException,
      );
      const conflict = prismaError('P2025');
      expect(() => rethrowLockWaitTimeout(conflict)).toThrow(conflict);
    });

    it('limitLockWait : réglage local à la transaction, durée en paramètre lié', async () => {
      const queryRaw = jest.fn().mockResolvedValue([]);
      const tx = { $queryRaw: queryRaw } as unknown as Prisma.TransactionClient;

      await limitLockWait(tx);

      const [parts, ...values] = queryRaw.mock.calls[0] as [
        string[],
        ...unknown[],
      ];
      expect(parts.join('?')).toContain("set_config('lock_timeout'");
      // `true` : valable pour la seule transaction, comme `SET LOCAL`.
      expect(parts.join('?')).toContain(', true)');
      expect(values).toEqual([STOCK_LOCK_TIMEOUT]);
    });

    it('le délai est plus court que les 5 secondes d’une transaction Prisma', () => {
      expect(STOCK_LOCK_TIMEOUT).toBe('3s');
    });
  });
});
