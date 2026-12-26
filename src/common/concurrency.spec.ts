import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  compareIds,
  isTransactionConflict,
  rethrowConcurrencyConflict,
} from './concurrency';
import { CONCURRENT_OPERATION_MESSAGE } from './messages';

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
});
