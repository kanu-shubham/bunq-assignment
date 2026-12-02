import { SingleFlight } from "./concurrency/singleFlight.js";

/**
 * Bounded LRU cache with TTL, plus getOrLoad() which combines cache-aside with
 * single-flight so an expiring hot key causes ONE reload, not a stampede.
 *
 * Bounded is not optional: an unbounded Map keyed by user input is a memory
 * leak and a DoS vector. Map preserves insertion order, so re-inserting on
 * read makes the first key the least recently used.
 */
export class TtlLruCache<V> {
  private m = new Map<string, { v: V; exp: number }>();
  private flight = new SingleFlight<V>();
  hits = 0;
  misses = 0;

  constructor(private max: number, private ttlMs: number, private now: () => number = Date.now) {}

  get(k: string): V | undefined {
    const e = this.m.get(k);
    if (!e) { this.misses++; return undefined; }
    if (e.exp <= this.now()) { this.m.delete(k); this.misses++; return undefined; }
    this.m.delete(k); this.m.set(k, e); // mark as recently used
    this.hits++;
    return e.v;
  }

  set(k: string, v: V, ttlMs = this.ttlMs) {
    this.m.delete(k);
    this.m.set(k, { v, exp: this.now() + ttlMs });
    while (this.m.size > this.max) this.m.delete(this.m.keys().next().value!);
  }

  delete(k: string) { this.m.delete(k); }
  get size() { return this.m.size; }

  async getOrLoad(k: string, load: () => Promise<V>): Promise<V> {
    const hit = this.get(k);
    if (hit !== undefined) return hit;
    return this.flight.do(k, async () => { const v = await load(); this.set(k, v); return v; });
  }
}
