import {
  HttpException,
  Logger,
  ServiceUnavailableException,
} from '@nestjs/common';
import type { RedisService } from '../../redis/services/redis.service';
import { ImportQuotaService, parisDay } from './import-quota.service';

// Compteur Redis simulé : un incrément atomique, jamais lire puis écrire.
function fakeRedis() {
  const counters = new Map<string, number>();
  const incrementWithExpiry = jest.fn(
    (key: string, ttlSeconds: number): Promise<number> => {
      void ttlSeconds;
      const next = (counters.get(key) ?? 0) + 1;
      counters.set(key, next);
      return Promise.resolve(next);
    },
  );
  return { counters, incrementWithExpiry };
}

function build(redis: { incrementWithExpiry: jest.Mock }) {
  return new ImportQuotaService(redis as unknown as RedisService);
}

const NOON = new Date('2026-12-06T12:00:00Z');

async function statusOf(promise: Promise<unknown>): Promise<HttpException> {
  try {
    await promise;
  } catch (error) {
    return error as HttpException;
  }
  throw new Error('une exception était attendue');
}

describe('parisDay', () => {
  it('donne le jour et les secondes écoulées à l’heure de Paris (hiver, UTC+1)', () => {
    expect(parisDay(new Date('2026-12-06T12:00:00Z'))).toEqual({
      day: '2026-12-06',
      secondsIntoDay: 13 * 3600,
    });
  });

  it('passe au jour suivant à minuit à Paris, pas à minuit UTC (hiver)', () => {
    expect(parisDay(new Date('2026-12-06T22:59:59Z')).day).toBe('2026-12-06');
    expect(parisDay(new Date('2026-12-06T23:00:00Z'))).toEqual({
      day: '2026-12-07',
      secondsIntoDay: 0,
    });
  });

  it('suit l’heure d’été (UTC+2)', () => {
    expect(parisDay(new Date('2026-07-14T21:59:59Z')).day).toBe('2026-07-14');
    expect(parisDay(new Date('2026-07-14T22:00:00Z')).day).toBe('2026-07-15');
  });

  it('ne renvoie jamais 24 h (minuit vaut 0 seconde)', () => {
    expect(parisDay(new Date('2026-12-06T23:00:00Z')).secondsIntoDay).toBe(0);
  });
});

describe('ImportQuotaService', () => {
  beforeEach(() => {
    jest.spyOn(Logger.prototype, 'error').mockImplementation();
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('incrémente avant tout et renvoie le reste du quota', async () => {
    const redis = fakeRedis();
    const service = build(redis);

    await expect(service.consume('user-1', NOON)).resolves.toEqual({
      limit: 10,
      remaining: 9,
    });
    expect(redis.incrementWithExpiry).toHaveBeenCalledTimes(1);
  });

  it('utilise la clé import:quota:<userId>:<jour de Paris>', async () => {
    const redis = fakeRedis();
    await build(redis).consume('user-1', new Date('2026-12-06T23:30:00Z'));

    expect([...redis.counters.keys()]).toEqual([
      'import:quota:user-1:2026-12-07',
    ]);
  });

  it('fait expirer la clé après la fin du jour (reste du jour + marge)', async () => {
    const redis = fakeRedis();
    await build(redis).consume('user-1', NOON);

    // 12 h UTC = 13 h à Paris : 11 h restantes + 1 h de marge.
    expect(redis.incrementWithExpiry).toHaveBeenCalledWith(
      'import:quota:user-1:2026-12-06',
      11 * 3600 + 3600,
    );
  });

  it('accepte le 10e import et refuse le 11e en 429 avec 0 restant', async () => {
    const redis = fakeRedis();
    const service = build(redis);

    let last = { limit: 10, remaining: 99 };
    for (let i = 0; i < 10; i++) last = await service.consume('user-1', NOON);
    expect(last).toEqual({ limit: 10, remaining: 0 });

    const error = await statusOf(service.consume('user-1', NOON));
    expect(error.getStatus()).toBe(429);
    expect(error.getResponse()).toMatchObject({
      statusCode: 429,
      message:
        'Tu as atteint la limite de 10 imports de recettes par jour. Réessaie demain.',
      quota: { limit: 10, remaining: 0 },
    });
  });

  it('continue de refuser au-delà du 11e', async () => {
    const redis = fakeRedis();
    const service = build(redis);
    for (let i = 0; i < 10; i++) await service.consume('user-1', NOON);
    for (let i = 0; i < 3; i++) {
      expect(
        (await statusOf(service.consume('user-1', NOON))).getStatus(),
      ).toBe(429);
    }
  });

  it('repart de zéro le jour suivant (heure de Paris)', async () => {
    const redis = fakeRedis();
    const service = build(redis);
    for (let i = 0; i < 10; i++) await service.consume('user-1', NOON);

    await expect(
      service.consume('user-1', new Date('2026-12-06T23:00:00Z')),
    ).resolves.toEqual({ limit: 10, remaining: 9 });
  });

  it('compte chaque utilisateur séparément', async () => {
    const redis = fakeRedis();
    const service = build(redis);
    for (let i = 0; i < 10; i++) await service.consume('user-1', NOON);

    await expect(service.consume('user-2', NOON)).resolves.toEqual({
      limit: 10,
      remaining: 9,
    });
  });

  it('reste exact sous 25 requêtes simultanées : 10 acceptées, 15 refusées', async () => {
    const redis = fakeRedis();
    const service = build(redis);

    const results = await Promise.allSettled(
      Array.from({ length: 25 }, () => service.consume('user-1', NOON)),
    );

    const accepted = results.filter((r) => r.status === 'fulfilled');
    const refused = results.filter((r) => r.status === 'rejected');
    expect(accepted).toHaveLength(10);
    expect(refused).toHaveLength(15);
    const remaining = accepted
      .map((r) => (r as PromiseFulfilledResult<{ remaining: number }>).value)
      .map((quota) => quota.remaining)
      .sort((a, b) => a - b);
    expect(remaining).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8, 9]);
  });

  it('échoue fermé en 503 générique quand Redis renvoie une erreur', async () => {
    const redis = {
      incrementWithExpiry: jest
        .fn()
        .mockRejectedValue(new Error('ECONNREFUSED 127.0.0.1:6379')),
    };
    const error = await statusOf(build(redis).consume('user-1', NOON));

    expect(error).toBeInstanceOf(ServiceUnavailableException);
    expect(error.getStatus()).toBe(503);
    expect(JSON.stringify(error.getResponse())).not.toContain('ECONNREFUSED');
  });

  it('échoue fermé en 503 quand Redis ne répond pas dans le délai', async () => {
    jest.useFakeTimers();
    try {
      const redis = {
        incrementWithExpiry: jest.fn(
          () => new Promise<number>(() => undefined),
        ),
      };
      const pending = statusOf(build(redis).consume('user-1', NOON));
      await jest.advanceTimersByTimeAsync(2000);
      expect((await pending).getStatus()).toBe(503);
    } finally {
      jest.useRealTimers();
    }
  });
});
