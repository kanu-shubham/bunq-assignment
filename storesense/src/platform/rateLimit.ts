/**
 * Token bucket: each client has a bucket of `capacity` tokens that refills at
 * `refillPerSec`. A request takes a token or is rejected with 429 + Retry-After.
 * Allows short bursts (up to capacity) while capping the sustained rate.
 *
 * This one is per process. With N gateway replicas the effective limit is N x;
 * a shared limit needs a shared store (a Redis Lua script doing the same math
 * atomically), which is the usual production setup.
 */
export class TokenBucketLimiter {
  private buckets = new Map<string, { tokens: number; at: number }>();
  constructor(private capacity: number, private refillPerSec: number, private maxKeys = 50_000, private now: () => number = Date.now) {}

  take(key: string, cost = 1): { ok: boolean; remaining: number; retryAfterMs: number } {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b) b = { tokens: this.capacity, at: t };
    else this.buckets.delete(key); // LRU: re-insert below
    b.tokens = Math.min(this.capacity, b.tokens + ((t - b.at) / 1000) * this.refillPerSec);
    b.at = t;
    this.buckets.set(key, b);
    if (this.buckets.size > this.maxKeys) this.buckets.delete(this.buckets.keys().next().value!);
    if (b.tokens >= cost) { b.tokens -= cost; return { ok: true, remaining: Math.floor(b.tokens), retryAfterMs: 0 }; }
    return { ok: false, remaining: 0, retryAfterMs: Math.ceil(((cost - b.tokens) / this.refillPerSec) * 1000) };
  }
}
