import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  NotFoundException,
} from '@nestjs/common';
import { Test, TestingModule } from '@nestjs/testing';
import { Prisma, Unit } from '@prisma/client';
import {
  ACCESS_DENIED_MESSAGE,
  CONCURRENT_OPERATION_MESSAGE,
  STOCK_BUSY_MESSAGE,
} from '../../common/messages';
import {
  StockBusyException,
  StockQueueFullException,
} from '../../common/stock-busy.exception';

import { IngredientsService } from '../../ingredients/services/ingredients.service';
import { PrismaService } from '../../prisma/services/prisma.service';
import { UserWriteQueue } from '../../common/user-write-queue';
import { StockService } from './stock.service';

describe('StockService', () => {
  let service: StockService;
  let queue: UserWriteQueue;
  // Le contrôle d'appartenance de l'ingrédient est celui d'IngredientsService
  // (testé dans son propre fichier) ; l'ingrédient relu sous verrou reste lu ici.
  let ingredients: { ensureOwnedIngredient: jest.Mock };
  let prisma: {
    stock: {
      findMany: jest.Mock;
      findUnique: jest.Mock;
      create: jest.Mock;
      update: jest.Mock;
      delete: jest.Mock;
    };
    ingredient: { findFirst: jest.Mock };
    $queryRaw: jest.Mock;
    $transaction: jest.Mock;
  };

  const ownedStock = {
    id: 'stock-1',
    userId: 'user-1',
    ingredientId: 'ingredient-1',
    quantity: 500,
    unit: Unit.G,
    expiresAt: null,
  };

  // L'unité de l'ingrédient est définitive : le stock y est toujours
  // enregistré.
  const flour = {
    id: 'ingredient-1',
    name: 'Farine',
    defaultUnit: Unit.G,
  };

  beforeEach(async () => {
    prisma = {
      stock: {
        findMany: jest.fn(),
        findUnique: jest.fn(),
        create: jest.fn(),
        update: jest.fn(),
        delete: jest.fn(),
      },
      ingredient: {
        findFirst: jest.fn().mockResolvedValue(flour),
      },
      // Verrou de stock de l'utilisateur (`lockUserStock`).
      $queryRaw: jest.fn().mockResolvedValue([]),
      $transaction: jest.fn(),
    };
    // Transaction interactive simulée : le rappel reçoit le même client.
    prisma.$transaction.mockImplementation(
      (callback: (tx: typeof prisma) => Promise<unknown>) => callback(prisma),
    );
    ingredients = { ensureOwnedIngredient: jest.fn().mockResolvedValue(flour) };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        StockService,
        { provide: PrismaService, useValue: prisma },
        UserWriteQueue,
        { provide: IngredientsService, useValue: ingredients },
      ],
    }).compile();

    service = module.get<StockService>(StockService);
    queue = module.get<UserWriteQueue>(UserWriteQueue);
  });

  it('should be defined', () => {
    expect(service).toBeDefined();
  });

  it('lists the stock of the given user', async () => {
    prisma.stock.findMany.mockResolvedValue([ownedStock]);

    const result = await service.findAll('user-1', {});

    expect(result).toEqual([ownedStock]);
    expect(prisma.stock.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { userId: 'user-1' } }),
    );
  });

  it('filters to items expiring soon', async () => {
    let capturedWhere: { expiresAt?: { not: null; lte: Date } } | undefined;
    prisma.stock.findMany.mockImplementation(
      (args: { where: { expiresAt?: { not: null; lte: Date } } }) => {
        capturedWhere = args.where;
        return Promise.resolve([ownedStock]);
      },
    );

    await service.findAll('user-1', { expiringSoon: true });

    expect(capturedWhere?.expiresAt?.not).toBeNull();
    expect(capturedWhere?.expiresAt?.lte).toBeInstanceOf(Date);
  });

  it('creates a new stock entry', async () => {
    prisma.stock.create.mockResolvedValue(ownedStock);

    const result = await service.create('user-1', {
      ingredientId: 'ingredient-1',
      quantity: 500,
      unit: Unit.G,
    });

    expect(result).toEqual(ownedStock);
    const [args] = prisma.stock.create.mock.calls[0] as [
      { data: { quantity: number; unit: Unit } },
    ];
    expect(args.data).toMatchObject({ quantity: 500, unit: Unit.G });
  });

  it('converts a compatible unit into the ingredient unit', async () => {
    prisma.stock.create.mockResolvedValue(ownedStock);

    await service.create('user-1', {
      ingredientId: 'ingredient-1',
      quantity: 1.5,
      unit: Unit.KG,
    });

    const [args] = prisma.stock.create.mock.calls[0] as [
      { data: { quantity: number; unit: Unit } },
    ];
    expect(args.data).toMatchObject({ quantity: 1500, unit: Unit.G });
  });

  it('rejects a unit without equivalent in the ingredient unit', async () => {
    await expect(
      service.create('user-1', {
        ingredientId: 'ingredient-1',
        quantity: 2,
        unit: Unit.ML,
      }),
    ).rejects.toThrow("L'unité ml n'est pas compatible avec « Farine » (g)");
    expect(prisma.stock.create).not.toHaveBeenCalled();
  });

  it('rejects an ingredient of another user (403)', async () => {
    ingredients.ensureOwnedIngredient.mockRejectedValue(
      new ForbiddenException(ACCESS_DENIED_MESSAGE),
    );

    await expect(
      service.create('user-1', {
        ingredientId: 'ingredient-2',
        quantity: 1,
        unit: Unit.G,
      }),
    ).rejects.toThrow(new ForbiddenException(ACCESS_DENIED_MESSAGE));
    expect(ingredients.ensureOwnedIngredient).toHaveBeenCalledWith(
      'user-1',
      'ingredient-2',
    );
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.stock.create).not.toHaveBeenCalled();
  });

  it('rejects an unknown ingredient (404)', async () => {
    ingredients.ensureOwnedIngredient.mockRejectedValue(
      new NotFoundException('Ingrédient introuvable'),
    );

    await expect(
      service.create('user-1', {
        ingredientId: 'inconnu',
        quantity: 1,
        unit: Unit.G,
      }),
    ).rejects.toThrow(new NotFoundException('Ingrédient introuvable'));
    expect(prisma.$transaction).not.toHaveBeenCalled();
    expect(prisma.stock.create).not.toHaveBeenCalled();
  });

  it('rejects a quantity that rounds down to zero', async () => {
    await expect(
      service.create('user-1', {
        ingredientId: 'ingredient-1',
        quantity: 0.0000001,
        unit: Unit.KG,
      }),
    ).rejects.toBeInstanceOf(BadRequestException);
  });

  it('throws ConflictException when the ingredient is already in stock', async () => {
    prisma.stock.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
        code: 'P2002',
        clientVersion: '7.8.0',
      }),
    );

    await expect(
      service.create('user-1', {
        ingredientId: 'ingredient-1',
        quantity: 500,
        unit: Unit.G,
      }),
    ).rejects.toBeInstanceOf(ConflictException);
  });

  it('updates an owned stock entry', async () => {
    prisma.stock.findUnique.mockResolvedValue(ownedStock);
    prisma.stock.update.mockResolvedValue({ ...ownedStock, quantity: 250 });

    const result = await service.update('user-1', 'stock-1', { quantity: 250 });

    expect(result.quantity).toBe(250);
  });

  it('throws ForbiddenException when updating a stock entry owned by another user', async () => {
    prisma.stock.findUnique.mockResolvedValue({
      ...ownedStock,
      userId: 'someone-else',
    });

    await expect(
      service.update('user-1', 'stock-1', { quantity: 250 }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    expect(prisma.stock.update).not.toHaveBeenCalled();
  });

  it('throws NotFoundException when removing a missing stock entry', async () => {
    prisma.stock.findUnique.mockResolvedValue(null);

    await expect(service.remove('user-1', 'missing')).rejects.toBeInstanceOf(
      NotFoundException,
    );
  });

  it('removes an owned stock entry', async () => {
    prisma.stock.findUnique.mockResolvedValue(ownedStock);
    prisma.stock.delete.mockResolvedValue(ownedStock);

    await service.remove('user-1', 'stock-1');

    expect(prisma.stock.delete).toHaveBeenCalledWith({
      where: { id: 'stock-1', userId: 'user-1' },
    });
  });
  it('converts spoons into grams with the ingredient equivalence', async () => {
    prisma.ingredient.findFirst.mockResolvedValue({
      id: 'ingredient-1',
      name: 'Farine',
      defaultUnit: Unit.G,
      gramsPerTablespoon: 10,
    });
    prisma.stock.create.mockResolvedValue(ownedStock);

    await service.create('user-1', {
      ingredientId: 'ingredient-1',
      quantity: 2,
      unit: Unit.CUILLERE_A_SOUPE,
    });

    const [args] = prisma.stock.create.mock.calls[0] as [
      { data: { quantity: number; unit: Unit } },
    ];
    expect(args.data).toMatchObject({ quantity: 20, unit: Unit.G });
  });

  it('asks for the equivalence when the unit needs one', async () => {
    await expect(
      service.create('user-1', {
        ingredientId: 'ingredient-1',
        quantity: 2,
        unit: Unit.CL,
      }),
    ).rejects.toThrow("renseigne d'abord son équivalence");
  });
  it('converts spoons into grams with the universal fallback (15 g) when the ingredient has no equivalence', async () => {
    prisma.stock.create.mockResolvedValue(ownedStock);

    await service.create('user-1', {
      ingredientId: 'ingredient-1',
      quantity: 2,
      unit: Unit.CUILLERE_A_SOUPE,
    });

    const [args] = prisma.stock.create.mock.calls[0] as [
      { data: { quantity: number; unit: Unit } },
    ];
    expect(args.data).toMatchObject({ quantity: 30, unit: Unit.G });
  });

  describe('verrou de stock de l’utilisateur (#142)', () => {
    const prismaError = (code: string) =>
      new Prisma.PrismaClientKnownRequestError('erreur', {
        code,
        clientVersion: '7.8.0',
      });
    const record = (label: string, result: unknown) =>
      jest.fn().mockImplementation(() => {
        journal.push(label);
        return Promise.resolve(result);
      });
    // Journal commun : l'ordre exact des accès de chaque opération.
    let journal: string[];
    // Les deux requêtes brutes d'une écriture de stock, dans l'ordre : le délai
    // d'attente des verrous, puis le verrou de l'utilisateur.
    const recordSql = () =>
      jest.fn().mockImplementation((parts: string[]) => {
        journal.push(
          parts.join('?').includes('set_config')
            ? 'délai de verrou'
            : 'verrou utilisateur',
        );
        return Promise.resolve([]);
      });

    beforeEach(() => {
      journal = [];
      prisma.$queryRaw = recordSql();
      prisma.ingredient.findFirst = record('lecture ingrédient', flour);
      ingredients.ensureOwnedIngredient = record('contrôle ingrédient', flour);
      prisma.stock.findUnique = record('contrôle appartenance', ownedStock);
      prisma.stock.create = record('création', ownedStock);
      prisma.stock.update = record('modification', ownedStock);
      prisma.stock.delete = record('suppression', ownedStock);
    });

    const newStock = {
      ingredientId: 'ingredient-1',
      quantity: 500,
      unit: Unit.G,
    };

    it('création : contrôle de l’ingrédient avant la file, puis verrou, puis relecture (unité à jour), puis écriture', async () => {
      await service.create('user-1', newStock);

      expect(journal).toEqual([
        'contrôle ingrédient',
        'délai de verrou',
        'verrou utilisateur',
        'lecture ingrédient',
        'création',
      ]);
      expect(prisma.$transaction).toHaveBeenCalledTimes(1);
    });

    it('modification : contrôle d’appartenance, puis verrou, puis écriture', async () => {
      await service.update('user-1', 'stock-1', { quantity: 250 });

      expect(journal).toEqual([
        'contrôle appartenance',
        'délai de verrou',
        'verrou utilisateur',
        'modification',
      ]);
      expect(prisma.stock.update).toHaveBeenCalledWith(
        expect.objectContaining({ where: { id: 'stock-1', userId: 'user-1' } }),
      );
    });

    it('suppression : contrôle d’appartenance, puis verrou, puis écriture', async () => {
      await service.remove('user-1', 'stock-1');

      expect(journal).toEqual([
        'contrôle appartenance',
        'délai de verrou',
        'verrou utilisateur',
        'suppression',
      ]);
    });

    it('dérive la clé de l’utilisateur du jeton', async () => {
      await service.create('user-1', newStock);

      const values = (prisma.$queryRaw.mock.calls[1] as unknown[]).slice(1);
      expect(values).toHaveLength(1);
      expect(String(values[0])).toContain('user-1');
    });

    it('création : ingrédient d’un autre utilisateur en 403, sans écriture', async () => {
      ingredients.ensureOwnedIngredient.mockRejectedValue(
        new ForbiddenException(ACCESS_DENIED_MESSAGE),
      );

      await expect(service.create('user-1', newStock)).rejects.toBeInstanceOf(
        ForbiddenException,
      );

      expect(prisma.stock.create).not.toHaveBeenCalled();
    });

    it('création : ingrédient supprimé entre le contrôle et le verrou en 404, sans écriture', async () => {
      prisma.ingredient.findFirst.mockResolvedValue(null);

      await expect(service.create('user-1', newStock)).rejects.toBeInstanceOf(
        NotFoundException,
      );

      expect(prisma.stock.create).not.toHaveBeenCalled();
    });

    it('création : unité incompatible en 400 sans écriture', async () => {
      await expect(
        service.create('user-1', { ...newStock, unit: Unit.ML }),
      ).rejects.toBeInstanceOf(BadRequestException);

      expect(prisma.stock.create).not.toHaveBeenCalled();
    });

    it('modification : stock d’un autre utilisateur en 403, sans transaction ni verrou', async () => {
      prisma.stock.findUnique.mockResolvedValue({
        ...ownedStock,
        userId: 'someone-else',
      });

      await expect(
        service.update('user-1', 'stock-1', { quantity: 250 }),
      ).rejects.toBeInstanceOf(ForbiddenException);

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('suppression : stock introuvable en 404, sans transaction ni verrou', async () => {
      prisma.stock.findUnique.mockResolvedValue(null);

      await expect(service.remove('user-1', 'missing')).rejects.toBeInstanceOf(
        NotFoundException,
      );

      expect(prisma.$transaction).not.toHaveBeenCalled();
      expect(prisma.$queryRaw).not.toHaveBeenCalled();
    });

    it('création : deux créations simultanées du même ingrédient, la seconde reçoit 409 « déjà en stock »', async () => {
      prisma.stock.create.mockRejectedValue(prismaError('P2002'));

      await expect(service.create('user-1', newStock)).rejects.toThrow(
        new ConflictException('Cet ingrédient est déjà en stock'),
      );
    });

    it('modification : ligne supprimée entre le contrôle et l’écriture en 409 (et non 500)', async () => {
      prisma.stock.update.mockRejectedValue(prismaError('P2025'));

      await expect(
        service.update('user-1', 'stock-1', { quantity: 250 }),
      ).rejects.toThrow(new ConflictException(CONCURRENT_OPERATION_MESSAGE));
    });

    it('suppression : ligne déjà supprimée entre le contrôle et l’écriture en 409 (et non 500)', async () => {
      prisma.stock.delete.mockRejectedValue(prismaError('P2025'));

      await expect(service.remove('user-1', 'stock-1')).rejects.toThrow(
        new ConflictException(CONCURRENT_OPERATION_MESSAGE),
      );
    });

    it('interblocage PostgreSQL pendant la prise du verrou : 409, aucune écriture', async () => {
      prisma.$queryRaw.mockRejectedValue(
        Object.assign(new Error('deadlock detected'), {
          name: 'DriverAdapterError',
          cause: { originalCode: '40P01', kind: 'postgres' },
        }),
      );

      await expect(service.create('user-1', newStock)).rejects.toThrow(
        new ConflictException(CONCURRENT_OPERATION_MESSAGE),
      );
      await expect(
        service.update('user-1', 'stock-1', { quantity: 250 }),
      ).rejects.toThrow(new ConflictException(CONCURRENT_OPERATION_MESSAGE));
      await expect(service.remove('user-1', 'stock-1')).rejects.toThrow(
        new ConflictException(CONCURRENT_OPERATION_MESSAGE),
      );

      expect(prisma.stock.create).not.toHaveBeenCalled();
      expect(prisma.stock.update).not.toHaveBeenCalled();
      expect(prisma.stock.delete).not.toHaveBeenCalled();
    });

    it('autre erreur de base : relancée telle quelle', async () => {
      const unexpected = prismaError('P2003');
      prisma.stock.update.mockRejectedValue(unexpected);

      await expect(
        service.update('user-1', 'stock-1', { quantity: 250 }),
      ).rejects.toBe(unexpected);
    });
  });

  describe('file des écritures et attente de verrou (#142)', () => {
    const lockTimeout = () =>
      Object.assign(new Error('canceling statement due to lock timeout'), {
        name: 'DriverAdapterError',
        cause: { originalCode: '55P03', kind: 'postgres' },
      });
    const expired = () =>
      new Prisma.PrismaClientKnownRequestError('Transaction API error', {
        code: 'P2028',
        clientVersion: '7.8.0',
      });

    const input = { ingredientId: 'ingredient-1', quantity: 500, unit: Unit.G };
    const writes = [
      ['création', () => service.create('user-1', input)],
      [
        'modification',
        () => service.update('user-1', 'stock-1', { quantity: 250 }),
      ],
      ['suppression', () => service.remove('user-1', 'stock-1')],
    ] as const;

    beforeEach(() => {
      prisma.stock.findUnique.mockResolvedValue(ownedStock);
      prisma.stock.create.mockResolvedValue(ownedStock);
      prisma.stock.update.mockResolvedValue(ownedStock);
      prisma.stock.delete.mockResolvedValue(ownedStock);
    });

    it.each(writes)(
      '%s : passe par la file de l’utilisateur du jeton',
      async (_name, write) => {
        const run = jest.spyOn(queue, 'run');

        await write();

        expect(run).toHaveBeenCalledTimes(1);
        expect(run).toHaveBeenCalledWith('user-1', expect.any(Function));
        expect(queue.trackedUsers).toBe(0);
      },
    );

    it.each([
      ['inconnu', new NotFoundException('Ingrédient introuvable')],
      ['d’un autre utilisateur', new ForbiddenException(ACCESS_DENIED_MESSAGE)],
    ] as const)(
      'création : ingrédient %s refusé, la file n’est pas touchée',
      async (_label, failure) => {
        const run = jest.spyOn(queue, 'run');
        ingredients.ensureOwnedIngredient.mockRejectedValue(failure);

        await expect(service.create('user-1', input)).rejects.toBe(failure);

        expect(run).not.toHaveBeenCalled();
      },
    );

    it.each([
      [
        'modification',
        () => service.update('user-1', 'stock-1', { quantity: 250 }),
      ],
      ['suppression', () => service.remove('user-1', 'stock-1')],
    ] as const)(
      '%s : stock d’un autre utilisateur (403), la file n’est pas touchée',
      async (_name, write) => {
        const run = jest.spyOn(queue, 'run');
        prisma.stock.findUnique.mockResolvedValue({
          ...ownedStock,
          userId: 'someone-else',
        });

        await expect(write()).rejects.toBeInstanceOf(ForbiddenException);

        expect(run).not.toHaveBeenCalled();
      },
    );

    it.each(writes)(
      '%s : file pleine, refus immédiat sans transaction ni écriture',
      async (_name, write) => {
        jest
          .spyOn(queue, 'run')
          .mockRejectedValue(new StockQueueFullException());

        await expect(write()).rejects.toBeInstanceOf(StockQueueFullException);

        expect(prisma.$transaction).not.toHaveBeenCalled();
        expect(prisma.stock.create).not.toHaveBeenCalled();
        expect(prisma.stock.update).not.toHaveBeenCalled();
        expect(prisma.stock.delete).not.toHaveBeenCalled();
      },
    );

    describe.each(writes)(
      '%s : attente de verrou trop longue',
      (_name, write) => {
        it.each([
          ['verrou de l’utilisateur (55P03)', lockTimeout],
          ['transaction expirée (P2028)', expired],
        ])('%s : 503, rien n’est écrit', async (_cause, makeError) => {
          prisma.$queryRaw
            .mockResolvedValueOnce([])
            .mockRejectedValue(makeError());

          const attempt = write();

          await expect(attempt).rejects.toBeInstanceOf(StockBusyException);
          await expect(attempt).rejects.toThrow(STOCK_BUSY_MESSAGE);
          expect(prisma.stock.create).not.toHaveBeenCalled();
          expect(prisma.stock.update).not.toHaveBeenCalled();
          expect(prisma.stock.delete).not.toHaveBeenCalled();
        });

        it('la file est libérée : la demande suivante passe', async () => {
          prisma.$queryRaw
            .mockResolvedValueOnce([])
            .mockRejectedValueOnce(lockTimeout());
          await expect(write()).rejects.toBeInstanceOf(StockBusyException);

          await expect(write()).resolves.not.toThrow();
          expect(queue.trackedUsers).toBe(0);
        });
      },
    );

    it('le conflit d’unicité reste un 409 « déjà en stock » (inchangé)', async () => {
      prisma.stock.create.mockRejectedValue(
        new Prisma.PrismaClientKnownRequestError('Unique constraint failed', {
          code: 'P2002',
          clientVersion: '7.8.0',
        }),
      );

      await expect(service.create('user-1', input)).rejects.toThrow(
        new ConflictException('Cet ingrédient est déjà en stock'),
      );
    });
  });
});
