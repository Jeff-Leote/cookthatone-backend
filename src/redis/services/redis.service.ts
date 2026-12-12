import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import Redis from 'ioredis';

@Injectable()
export class RedisService implements OnModuleInit, OnModuleDestroy {
  private client: Redis;

  onModuleInit() {
    this.client = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
  }

  async onModuleDestroy() {
    await this.client.quit();
  }

  async getJson<T>(key: string): Promise<T | null> {
    const raw = await this.client.get(key);
    return raw ? (JSON.parse(raw) as T) : null;
  }

  async setJson(key: string, value: unknown, ttlSeconds: number) {
    await this.client.set(key, JSON.stringify(value), 'EX', ttlSeconds);
  }

  // INCR et EXPIRE dans une même transaction Redis : le compteur ne reste jamais
  // sans expiration, et deux requêtes simultanées ne lisent jamais la même valeur.
  async incrementWithExpiry(key: string, ttlSeconds: number): Promise<number> {
    const results = await this.client
      .multi()
      .incr(key)
      .expire(key, ttlSeconds)
      .exec();
    const [first, second] = results ?? [];
    if (!first || first[0] || typeof first[1] !== 'number') {
      throw new Error('Incrément Redis échoué');
    }
    // EXPIRE renvoie 1 quand l'expiration est posée : sans elle, la clé resterait.
    if (!second || second[0] || second[1] !== 1) {
      throw new Error('Expiration Redis échouée');
    }
    return first[1];
  }

  async deleteByPrefix(prefix: string) {
    const keysStream = this.client.scanStream({
      match: `${prefix}*`,
      count: 100,
    });
    for await (const keys of keysStream as AsyncIterable<string[]>) {
      if (keys.length > 0) {
        await this.client.del(...keys);
      }
    }
  }
}
