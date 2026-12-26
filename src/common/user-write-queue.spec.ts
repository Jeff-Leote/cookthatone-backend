import {
  MAX_WAITING_WRITES_PER_USER,
  UserWriteQueue,
} from './user-write-queue';
import { StockQueueFullException } from './stock-busy.exception';

// Tâche qui reste en cours tant qu'on ne l'a pas terminée à la main.
function manualTask(log: string[], label: string) {
  let finish!: () => void;
  let fail!: (error: Error) => void;
  const gate = new Promise<void>((resolve, reject) => {
    finish = resolve;
    fail = reject;
  });
  const task = async () => {
    log.push(`début ${label}`);
    await gate;
    log.push(`fin ${label}`);
    return label;
  };
  return { task, finish, fail };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

const fillQueue = (queue: UserWriteQueue, log: string[]) => {
  const tasks = Array.from(
    { length: MAX_WAITING_WRITES_PER_USER + 1 },
    (_, index) => manualTask(log, String(index)),
  );
  const accepted = tasks.map(({ task }) => queue.run('u1', task));
  return { tasks, accepted };
};

describe('UserWriteQueue', () => {
  let queue: UserWriteQueue;
  let log: string[];

  beforeEach(() => {
    queue = new UserWriteQueue();
    log = [];
  });

  it('exécute une opération et rend son résultat', async () => {
    await expect(queue.run('u1', () => Promise.resolve(42))).resolves.toBe(42);
  });

  it('exécute les opérations d’un même utilisateur une par une, dans l’ordre d’arrivée', async () => {
    const first = manualTask(log, 'a');
    const second = manualTask(log, 'b');
    const third = manualTask(log, 'c');

    const results = [
      queue.run('u1', first.task),
      queue.run('u1', second.task),
      queue.run('u1', third.task),
    ];
    await flush();
    expect(log).toEqual(['début a']);

    first.finish();
    await flush();
    expect(log).toEqual(['début a', 'fin a', 'début b']);

    second.finish();
    await flush();
    third.finish();
    await expect(Promise.all(results)).resolves.toEqual(['a', 'b', 'c']);
    expect(log).toEqual([
      'début a',
      'fin a',
      'début b',
      'fin b',
      'début c',
      'fin c',
    ]);
  });

  it('ne fait jamais attendre un utilisateur derrière un autre', async () => {
    const first = manualTask(log, 'u1');
    const other = manualTask(log, 'u2');

    const results = [queue.run('u1', first.task), queue.run('u2', other.task)];
    await flush();

    expect(log).toEqual(['début u1', 'début u2']);
    first.finish();
    other.finish();
    await Promise.all(results);
  });

  it(`accepte ${MAX_WAITING_WRITES_PER_USER} opérations en attente derrière celle en cours, puis refuse tout de suite`, async () => {
    const { tasks, accepted } = fillQueue(queue, log);
    await flush();

    const refused = manualTask(log, 'refusée');
    await expect(queue.run('u1', refused.task)).rejects.toBeInstanceOf(
      StockQueueFullException,
    );
    // Refusée sans jamais démarrer : aucune écriture, aucune connexion prise.
    expect(log).toEqual(['début 0']);

    for (const { finish } of tasks) {
      finish();
      await flush();
    }
    await expect(Promise.all(accepted)).resolves.toEqual([
      '0',
      '1',
      '2',
      '3',
      '4',
    ]);
    expect(log).not.toContain('début refusée');
  });

  it('accepte de nouveau des opérations dès que la file se vide', async () => {
    const { tasks, accepted } = fillQueue(queue, log);
    await flush();
    await expect(
      queue.run('u1', () => Promise.resolve(1)),
    ).rejects.toBeInstanceOf(StockQueueFullException);

    for (const { finish } of tasks) {
      finish();
    }
    await Promise.all(accepted);

    await expect(queue.run('u1', () => Promise.resolve(2))).resolves.toBe(2);
  });

  it('passe à l’opération suivante quand une opération échoue, et relance son erreur', async () => {
    const failing = manualTask(log, 'a');
    const next = manualTask(log, 'b');
    const boom = new Error('panne');

    const first = queue.run('u1', failing.task);
    const second = queue.run('u1', next.task);
    const firstOutcome = expect(first).rejects.toBe(boom);
    await flush();
    failing.fail(boom);
    await firstOutcome;
    await flush();

    expect(log).toEqual(['début a', 'début b']);
    next.finish();
    await expect(second).resolves.toBe('b');
  });

  it('relance l’erreur synchrone d’une opération sans bloquer la file', async () => {
    const boom = new Error('panne');

    await expect(
      queue.run('u1', () => {
        throw boom;
      }),
    ).rejects.toBe(boom);
    await expect(queue.run('u1', () => Promise.resolve('ok'))).resolves.toBe(
      'ok',
    );
  });

  describe('nettoyage de la table', () => {
    it('ne garde aucune entrée une fois les opérations terminées', async () => {
      await queue.run('u1', () => Promise.resolve());
      expect(queue.trackedUsers).toBe(0);
    });

    it('ne garde aucune entrée après une erreur', async () => {
      await expect(
        queue.run('u1', () => Promise.reject(new Error('panne'))),
      ).rejects.toThrow('panne');
      expect(queue.trackedUsers).toBe(0);
    });

    it('garde une seule entrée par utilisateur actif, retirée à la fin de sa file', async () => {
      const first = manualTask(log, 'a');
      const second = manualTask(log, 'b');
      const other = manualTask(log, 'c');

      const results = [
        queue.run('u1', first.task),
        queue.run('u1', second.task),
        queue.run('u2', other.task),
      ];
      await flush();
      expect(queue.trackedUsers).toBe(2);

      first.finish();
      second.finish();
      other.finish();
      await Promise.all(results);
      expect(queue.trackedUsers).toBe(0);
    });

    it('ne garde rien d’un refus pour file pleine', async () => {
      const { tasks, accepted } = fillQueue(queue, log);
      await flush();
      await queue.run('u1', () => Promise.resolve()).catch(() => undefined);

      for (const { finish } of tasks) {
        finish();
      }
      await Promise.all(accepted);
      expect(queue.trackedUsers).toBe(0);
    });

    it('ne fuit pas : 2 000 utilisateurs différents, aucune entrée à la fin', async () => {
      await Promise.all(
        Array.from({ length: 2000 }, (_, index) =>
          queue.run(`user-${index}`, () => Promise.resolve(index)),
        ),
      );
      expect(queue.trackedUsers).toBe(0);
    });
  });
});
