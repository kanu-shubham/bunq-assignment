/**
 * Collapse concurrent identical work: if 500 requests ask for the same
 * uncached value at once, run the loader ONCE and give all 500 the result.
 * Without it, a cache expiry becomes a "cache stampede" that hammers the DB.
 * (Name from Go's golang.org/x/sync/singleflight.)
 */
export class SingleFlight<V> {
  private inflight = new Map<string, Promise<V>>();
  get size() { return this.inflight.size; }
  do(key: string, fn: () => Promise<V>): Promise<V> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const p = fn().finally(() => this.inflight.delete(key));
    this.inflight.set(key, p);
    return p;
  }
}
