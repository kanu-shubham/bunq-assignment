import { createHash } from 'node:crypto';

/**
 * CONSISTENT HASHING: map keys (accounts) to nodes (shards, cache servers) so that
 * adding or removing a node moves only about 1/N of the keys.
 *
 * With plain `hash(key) % N`, going from 4 to 5 nodes moves ~80% of keys: every
 * cache goes cold at once and data must be reshuffled. On a ring, each node owns
 * the arc before its points; virtual nodes (many points per node) even out the load.
 */
function hash32(value: string): number {
  return createHash('md5').update(value).digest().readUInt32BE(0);
}

export class ConsistentHashRing {
  private readonly virtualNodes: number;
  private ring: Array<{ point: number; node: string }> = [];

  constructor(nodes: string[] = [], virtualNodes = 150) {
    this.virtualNodes = virtualNodes;
    nodes.forEach((n) => this.add(n));
  }

  add(node: string): void {
    for (let i = 0; i < this.virtualNodes; i++) this.ring.push({ point: hash32(`${node}#${i}`), node });
    this.ring.sort((a, b) => a.point - b.point);
  }

  remove(node: string): void {
    this.ring = this.ring.filter((e) => e.node !== node);
  }

  get(key: string): string {
    if (this.ring.length === 0) throw new Error('ring is empty');
    const h = hash32(key);
    let lo = 0;
    let hi = this.ring.length - 1;
    if (h > this.ring[hi]!.point) return this.ring[0]!.node; // wrap around
    while (lo < hi) {               // first point >= h
      const mid = (lo + hi) >>> 1;
      if (this.ring[mid]!.point < h) lo = mid + 1;
      else hi = mid;
    }
    return this.ring[lo]!.node;
  }
}
