import { RedisService } from './redis.service';

describe('RedisService', () => {
  function buildService(keyBatches: string[][]) {
    const client = {
      scanStream: jest.fn().mockReturnValue(keyBatches),
      del: jest.fn().mockResolvedValue(1),
    };
    const service = new RedisService();
    (service as unknown as { client: typeof client }).client = client;
    return { service, client };
  }

  it('deletes every key matching the prefix across scan batches', async () => {
    const { service, client } = buildService([
      ['recipes:user-1:a:1:20', 'recipes:user-1::1:20'],
      [],
      ['recipes:user-1:b:1:20'],
    ]);

    await service.deleteByPrefix('recipes:user-1:');

    expect(client.scanStream).toHaveBeenCalledWith({
      match: 'recipes:user-1:*',
      count: 100,
    });
    expect(client.del).toHaveBeenCalledTimes(2);
    expect(client.del).toHaveBeenNthCalledWith(
      1,
      'recipes:user-1:a:1:20',
      'recipes:user-1::1:20',
    );
    expect(client.del).toHaveBeenNthCalledWith(2, 'recipes:user-1:b:1:20');
  });

  it('does not call del when nothing matches', async () => {
    const { service, client } = buildService([[]]);

    await service.deleteByPrefix('recipes:user-1:');

    expect(client.del).not.toHaveBeenCalled();
  });

  describe('incrementWithExpiry', () => {
    function buildWithExec(exec: jest.Mock) {
      const chain = {
        incr: jest.fn().mockReturnThis(),
        expire: jest.fn().mockReturnThis(),
        exec,
      };
      const client = { multi: jest.fn().mockReturnValue(chain) };
      const service = new RedisService();
      (service as unknown as { client: typeof client }).client = client;
      return { service, chain };
    }

    it('incrémente et pose l’expiration dans une même transaction', async () => {
      const { service, chain } = buildWithExec(
        jest.fn().mockResolvedValue([
          [null, 3],
          [null, 1],
        ]),
      );

      await expect(service.incrementWithExpiry('k', 60)).resolves.toBe(3);
      expect(chain.incr).toHaveBeenCalledWith('k');
      expect(chain.expire).toHaveBeenCalledWith('k', 60);
    });

    it('lève une erreur quand la transaction est abandonnée ou en échec', async () => {
      await expect(
        buildWithExec(
          jest.fn().mockResolvedValue(null),
        ).service.incrementWithExpiry('k', 60),
      ).rejects.toThrow();
      await expect(
        buildWithExec(
          jest.fn().mockResolvedValue([[new Error('x'), null]]),
        ).service.incrementWithExpiry('k', 60),
      ).rejects.toThrow();
    });

    it("lève une erreur quand seul l'EXPIRE échoue ou n'a pas posé d'expiration", async () => {
      const incrOk: [null, number] = [null, 4];
      await expect(
        buildWithExec(
          jest.fn().mockResolvedValue([incrOk, [new Error('expire'), null]]),
        ).service.incrementWithExpiry('k', 60),
      ).rejects.toThrow('Expiration Redis échouée');
      // EXPIRE renvoie 0 quand la clé n'existe plus : aucune expiration posée.
      await expect(
        buildWithExec(
          jest.fn().mockResolvedValue([incrOk, [null, 0]]),
        ).service.incrementWithExpiry('k', 60),
      ).rejects.toThrow('Expiration Redis échouée');
      // Résultat d'EXPIRE absent de la réponse.
      await expect(
        buildWithExec(
          jest.fn().mockResolvedValue([incrOk]),
        ).service.incrementWithExpiry('k', 60),
      ).rejects.toThrow('Expiration Redis échouée');
    });
  });
});
