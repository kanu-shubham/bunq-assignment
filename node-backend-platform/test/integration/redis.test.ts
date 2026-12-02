import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { Redis } from 'ioredis';
import './helpers.ts';
import { fakeProducer } from './helpers.ts';
import { CacheAside } from '../../src/lib/cache.ts';
import { RedisTokenBucket } from '../../src/lib/rateLimit.ts';
import { RiskService } from '../../src/services/risk/risk.ts';
import type { Producer } from 'kafkajs';

const REDIS_URL = process.env.REDIS_URL ?? 'redis://localhost:6379';
let instanceA: Redis;
let instanceB: Redis;

before(() => { instanceA = new Redis(REDIS_URL); instanceB = new Redis(REDIS_URL); });
after(async () => { await instanceA.quit(); await instanceB.quit(); });

test('the Redis rate limit is shared by every gateway instance', async () => {
  const opts = { capacity: 10, refillPerSec: 1, prefix: `test:${randomUUID()}:` };
  const gatewayA = new RedisTokenBucket(instanceA, opts);
  const gatewayB = new RedisTokenBucket(instanceB, opts);
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 ? gatewayA : gatewayB).take('client-1')));
  assert.equal(results.filter((r) => r.allowed).length, 10, 'capacity 10 in total, not 10 per instance');
  assert.ok(results.find((r) => !r.allowed)!.retryAfterMs > 0);
});

test('when Redis is down the limiter falls back to a local limit instead of failing', async () => {
  const dead = new Redis('redis://localhost:6399', { maxRetriesPerRequest: 0, enableOfflineQueue: false, lazyConnect: true, retryStrategy: () => null });
  dead.on('error', () => {});
  const limiter = new RedisTokenBucket(dead, { capacity: 3, refillPerSec: 1 });
  const results = await Promise.all(Array.from({ length: 5 }, () => limiter.take('c')));
  assert.equal(results.filter((r) => r.allowed).length, 3);
  dead.disconnect();
});

test('cache-aside: 50 concurrent misses load once; then hits; invalidate forces a reload', async () => {
  const cache = new CacheAside(instanceA, { ttlSec: 5 });
  const key = `test:cache:${randomUUID()}`;
  let loads = 0;
  const loader = async () => { loads++; await sleep(20); return { value: 42 }; };
  const results = await Promise.all(Array.from({ length: 50 }, () => cache.get(key, loader)));
  assert.equal(loads, 1, 'stampede prevented');
  assert.ok(results.every((r) => r.value === 42));
  await cache.get(key, loader);
  assert.equal(loads, 1, 'served from Redis');
  await cache.invalidate(key);
  await cache.get(key, loader);
  assert.equal(loads, 2);
});

test('velocity rule: alerts once when an account exceeds 5 transfers per window; replays change nothing', async () => {
  const producer = fakeProducer();
  const risk = new RiskService({ redis: instanceA, producer: producer as unknown as Producer, windowSec: 60, maxTransfers: 5 });
  const account = randomUUID();
  const t0 = Date.now();
  const events = Array.from({ length: 8 }, (_, i) => ({
    eventId: randomUUID(), type: 'transfer.completed', occurredAt: new Date(t0 + i * 1000).toISOString(),
    data: { transferId: randomUUID(), fromAccount: account, toAccount: 'x', amountCents: 1, currency: 'EUR', status: 'COMPLETED' as const, reason: null },
  }));
  const results = [];
  for (const e of events) results.push(await risk.handle(e));
  assert.deepEqual(results.map((r) => r.count), [1, 2, 3, 4, 5, 6, 7, 8]);
  assert.deepEqual(results.map((r) => r.alerted), [false, false, false, false, false, true, false, false]);

  const replay = await risk.handle(events[3]!);
  assert.equal(replay.count, 8, 'the same eventId is not counted twice');
  assert.equal(producer.sent.length, 1, 'exactly one alert');
});

test('velocity rule: transfers spread beyond the window do not alert', async () => {
  const producer = fakeProducer();
  const risk = new RiskService({ redis: instanceA, producer: producer as unknown as Producer, windowSec: 60, maxTransfers: 5 });
  const account = randomUUID();
  for (let i = 0; i < 10; i++) {
    await risk.handle({
      eventId: randomUUID(), type: 'transfer.completed', occurredAt: new Date(Date.now() + i * 20_000).toISOString(),
      data: { transferId: randomUUID(), fromAccount: account, toAccount: 'x', amountCents: 1, currency: 'EUR', status: 'COMPLETED', reason: null },
    });
  }
  assert.equal(producer.sent.length, 0, 'at most 3 transfers fall in any 60 s window');
});
