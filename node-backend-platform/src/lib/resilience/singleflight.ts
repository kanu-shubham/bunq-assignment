/**
 * SINGLEFLIGHT (request coalescing): if 500 requests ask for the same key at the
 * same moment, run the expensive call ONCE and give all 500 the same result.
 *
 * Classic use: a popular cache entry expires and every request misses at once
 * ("cache stampede"), all hitting the database together. With singleflight the
 * database sees one query per key per instance.
 */
export class SingleFlight<V> {
  private readonly inflight = new Map<string, Promise<V>>();

  get size(): number {
    return this.inflight.size;
  }

  do(key: string, fn: () => Promise<V>): Promise<V> {
    const existing = this.inflight.get(key);
    if (existing) return existing;
    const promise = fn().finally(() => this.inflight.delete(key));
    this.inflight.set(key, promise);
    return promise;
  }
}
