import type { Redis } from 'ioredis';

/**
 * TOKEN BUCKET rate limiting. Each client has a bucket of `capacity` tokens that
 * refills at `refillPerSec`. A request takes one token; an empty bucket means 429.
 * Allows short bursts (up to capacity) while enforcing an average rate.
 */
export type RateLimitResult = { allowed: boolean; remaining: number; retryAfterMs: number };

export interface RateLimiter {
  take(key: string, cost?: number): Promise<RateLimitResult>;
}

/** Per-process limiter. Correct for ONE instance; with N instances each allows the full rate. */
export class MemoryTokenBucket implements RateLimiter {
  private readonly buckets = new Map<string, { tokens: number; ts: number }>();
  private readonly capacity: number;
  private readonly refillPerSec: number;
  private readonly now: () => number;

  constructor(opts: { capacity: number; refillPerSec: number; now?: () => number }) {
    this.capacity = opts.capacity;
    this.refillPerSec = opts.refillPerSec;
    this.now = opts.now ?? Date.now;
  }

  async take(key: string, cost = 1): Promise<RateLimitResult> {
    const now = this.now();
    const b = this.buckets.get(key) ?? { tokens: this.capacity, ts: now };
    b.tokens = Math.min(this.capacity, b.tokens + ((now - b.ts) * this.refillPerSec) / 1000);
    b.ts = now;
    let result: RateLimitResult;
    if (b.tokens >= cost) {
      b.tokens -= cost;
      result = { allowed: true, remaining: Math.floor(b.tokens), retryAfterMs: 0 };
    } else {
      result = { allowed: false, remaining: 0, retryAfterMs: Math.ceil(((cost - b.tokens) * 1000) / this.refillPerSec) };
    }
    this.buckets.set(key, b);
    return result;
  }
}

/**
 * Distributed limiter: the bucket lives in Redis, so ALL gateway instances share it.
 * The Lua script runs atomically inside Redis (no read-modify-write race between
 * instances) and uses Redis's own clock, so servers with skewed clocks agree.
 */
const TOKEN_BUCKET_LUA = `
local key = KEYS[1]
local capacity = tonumber(ARGV[1])
local refill = tonumber(ARGV[2])
local cost = tonumber(ARGV[3])
local t = redis.call('TIME')
local now = tonumber(t[1]) * 1000 + math.floor(tonumber(t[2]) / 1000)
local data = redis.call('HMGET', key, 'tokens', 'ts')
local tokens = tonumber(data[1])
local ts = tonumber(data[2])
if tokens == nil then tokens = capacity; ts = now end
tokens = math.min(capacity, tokens + math.max(0, now - ts) * refill / 1000)
local allowed = 0
local retry = 0
if tokens >= cost then
  tokens = tokens - cost
  allowed = 1
else
  retry = math.ceil((cost - tokens) * 1000 / refill)
end
redis.call('HSET', key, 'tokens', tostring(tokens), 'ts', now)
redis.call('PEXPIRE', key, math.ceil(capacity * 1000 / refill) + 1000)
return {allowed, math.floor(tokens), retry}
`;

type RedisWithBucket = Redis & {
  tokenBucket(key: string, capacity: number, refill: number, cost: number): Promise<[number, number, number]>;
};

export class RedisTokenBucket implements RateLimiter {
  private readonly redis: RedisWithBucket;
  private readonly capacity: number;
  private readonly refillPerSec: number;
  private readonly prefix: string;
  private readonly fallback: MemoryTokenBucket;

  constructor(redis: Redis, opts: { capacity: number; refillPerSec: number; prefix?: string }) {
    if (!('tokenBucket' in redis)) redis.defineCommand('tokenBucket', { numberOfKeys: 1, lua: TOKEN_BUCKET_LUA });
    this.redis = redis as RedisWithBucket;
    this.capacity = opts.capacity;
    this.refillPerSec = opts.refillPerSec;
    this.prefix = opts.prefix ?? 'rl:';
    this.fallback = new MemoryTokenBucket(opts);
  }

  async take(key: string, cost = 1): Promise<RateLimitResult> {
    try {
      const [allowed, remaining, retryAfterMs] = await this.redis.tokenBucket(
        this.prefix + key, this.capacity, this.refillPerSec, cost);
      return { allowed: allowed === 1, remaining, retryAfterMs };
    } catch {
      // Redis is down: fall back to a per-instance limit instead of blocking all traffic
      // (fail open, but still bounded). Choosing fail-open vs fail-closed is a business decision.
      return this.fallback.take(key, cost);
    }
  }
}
