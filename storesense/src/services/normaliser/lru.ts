/** Bounded set with LRU eviction (Map keeps insertion order). */
export class LruSet {
  private m = new Map<string, true>();
  constructor(private max: number) {}
  has(k: string) { return this.m.has(k); }
  add(k: string) {
    this.m.delete(k);
    this.m.set(k, true);
    if (this.m.size > this.max) this.m.delete(this.m.keys().next().value!);
  }
  get size() { return this.m.size; }
}
