import type { Redis } from 'ioredis';
import { SingleFlight } from './resilience/singleflight.ts';

/**
 * CACHE-ASIDE: read the cache; on a miss, load from the source and store it.
 *
 * Three production details:
 *  1. TTL jitter: entries written together must not expire together.
 *  2. Singleflight: one load per key per instance on a miss (no stampede).
 *  3. The cache is an optimisation, never a hard dependency: if Redis fails, load directly.
 * Trade-off to state out loud: cached data can be up to ttl seconds stale. Never cache
 * what must be exact (a balance used to approve a payment).
 */
export class CacheAside {
  private readonly redis: Redis;
  private readonly ttlSec: number;
  private readonly flight = new SingleFlight<unknown>();
  hits = 0;
  misses = 0;

  constructor(redis: Redis, opts: { ttlSec: number }) {
    this.redis = redis;
    this.ttlSec = opts.ttlSec;
  }

  async get<T>(key: string, loader: () => Promise<T>): Promise<T> {
    try {
      const cached = await this.redis.get(key);
      if (cached !== null) {
        this.hits++;
        return JSON.parse(cached) as T;
      }
    } catch {
      return loader();
    }
    this.misses++;
    return this.flight.do(key, async () => {
      const value = await loader();
      const ttlMs = Math.round(this.ttlSec * 1000 * (0.9 + Math.random() * 0.2)); // ±10% jitter
      await this.redis.set(key, JSON.stringify(value), 'PX', ttlMs).catch(() => {});
      return value;
    }) as Promise<T>;
  }

  async invalidate(key: string): Promise<void> {
    await this.redis.del(key).catch(() => {});
  }
}
