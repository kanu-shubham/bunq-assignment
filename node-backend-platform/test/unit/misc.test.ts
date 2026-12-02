import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ConsistentHashRing } from '../../src/lib/consistentHash.ts';
import { MemoryTokenBucket } from '../../src/lib/rateLimit.ts';
import { decodeCursor, encodeCursor } from '../../src/lib/pagination.ts';

test('token bucket allows a burst up to capacity, then refills over time', async () => {
  let now = 0;
  const bucket = new MemoryTokenBucket({ capacity: 5, refillPerSec: 2, now: () => now });
  for (let i = 0; i < 5; i++) assert.equal((await bucket.take('c')).allowed, true);
  const denied = await bucket.take('c');
  assert.equal(denied.allowed, false);
  assert.equal(denied.retryAfterMs, 500, '1 token at 2/s takes 500 ms');
  now += 500;
  assert.equal((await bucket.take('c')).allowed, true);
  assert.equal((await bucket.take('other')).allowed, true, 'buckets are per client');
});

test('consistent hashing spreads keys evenly over nodes', () => {
  const ring = new ConsistentHashRing(['a', 'b', 'c', 'd']);
  const counts: Record<string, number> = {};
  for (let i = 0; i < 20_000; i++) {
    const n = ring.get(`account-${i}`);
    counts[n] = (counts[n] ?? 0) + 1;
  }
  for (const c of Object.values(counts)) assert.ok(c > 4000 && c < 6000, `uneven: ${JSON.stringify(counts)}`);
});

test('adding a node moves about 1/N of keys with consistent hashing, ~80% with modulo', () => {
  const keys = Array.from({ length: 10_000 }, (_, i) => `account-${i}`);
  const ring = new ConsistentHashRing(['a', 'b', 'c', 'd']);
  const before = keys.map((k) => ring.get(k));
  ring.add('e');
  const moved = keys.filter((k, i) => ring.get(k) !== before[i]).length / keys.length;
  assert.ok(moved > 0.12 && moved < 0.28, `moved ${moved}`); // ideal 1/5 = 0.2

  const modMoved = keys.filter((k) => {
    const h = [...k].reduce((a, c) => (a * 31 + c.charCodeAt(0)) >>> 0, 7);
    return h % 4 !== h % 5;
  }).length / keys.length;
  assert.ok(modMoved > 0.7, `modulo moved ${modMoved}`);
});

test('keys always map to the same node', () => {
  const ring = new ConsistentHashRing(['a', 'b', 'c']);
  assert.equal(ring.get('alice'), ring.get('alice'));
});

test('cursor round-trips and rejects garbage', () => {
  const c = encodeCursor({ id: 123 });
  assert.deepEqual(decodeCursor(c), { id: 123 });
  assert.throws(() => decodeCursor('%%%not-base64%%%'));
});
