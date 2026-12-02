import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';
import Fastify, { type FastifyInstance } from 'fastify';
import { Redis } from 'ioredis';
import './helpers.ts';
import { CacheAside } from '../../src/lib/cache.ts';
import { ServiceClient } from '../../src/lib/http/client.ts';
import { buildServer } from '../../src/lib/http/server.ts';
import { MemoryTokenBucket } from '../../src/lib/rateLimit.ts';
import { registerGatewayRoutes } from '../../src/services/gateway/app.ts';

/**
 * The gateway runs in-process against a FAKE ledger whose behaviour each test
 * controls (fail, hang, succeed), to prove the resilience patterns under failure.
 */
type Behaviour = (req: { url: string; method: string; headers: Record<string, unknown> }) => Promise<{ status: number; body: unknown }>;
let behaviour: Behaviour;
let ledgerHits = 0;
let fakeLedger: FastifyInstance;
let redis: Redis;
let ledgerUrl: string;

before(async () => {
  fakeLedger = Fastify();
  fakeLedger.all('/*', async (req, reply) => {
    ledgerHits++;
    const { status, body } = await behaviour({ url: req.url, method: req.method, headers: req.headers });
    return reply.status(status).send(body);
  });
  ledgerUrl = await fakeLedger.listen({ port: 0, host: '127.0.0.1' });
  redis = new Redis(process.env.REDIS_URL ?? 'redis://localhost:6379');
});
after(async () => { await fakeLedger.close(); await redis.quit(); });

function gateway(opts: { capacity?: number; maxInFlight?: number; timeoutMs?: number; budgetMs?: number } = {}) {
  ledgerHits = 0;
  const app = buildServer({ defaultBudgetMs: opts.budgetMs ?? 2000 });
  registerGatewayRoutes(app, {
    ledger: new ServiceClient({ name: `ledger-${randomUUID()}`, baseUrl: ledgerUrl, timeoutMs: opts.timeoutMs ?? 300 }),
    rateLimiter: new MemoryTokenBucket({ capacity: opts.capacity ?? 1000, refillPerSec: opts.capacity === undefined ? 1000 : 1 }),
    cache: new CacheAside(redis, { ttlSec: 2 }),
    maxInFlight: opts.maxInFlight ?? 100,
  });
  return app;
}

test('proxies to the ledger and propagates the request id', async () => {
  behaviour = async (req) => ({ status: 200, body: { echoedRequestId: req.headers['x-request-id'], deadline: req.headers['x-request-deadline'] } });
  const res = await gateway().inject({ url: '/v1/accounts/abc', headers: { 'x-request-id': 'req-42' } });
  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['x-request-id'], 'req-42');
  assert.equal(res.json().echoedRequestId, 'req-42');
  assert.ok(Number(res.json().deadline) > Date.now(), 'deadline propagated downstream');
});

test('ledger 4xx responses pass through and do not count as failures', async () => {
  behaviour = async () => ({ status: 404, body: { error: { code: 'NOT_FOUND' } } });
  const app = gateway();
  for (let i = 0; i < 30; i++) assert.equal((await app.inject({ url: '/v1/accounts/x' })).statusCode, 404);
  assert.equal(ledgerHits, 30, 'no retries on 404, and the circuit stays closed');
});

test('a failing ledger opens the circuit: the gateway fails fast and stops calling it', async () => {
  behaviour = async () => ({ status: 500, body: {} });
  const app = gateway();
  const codes: number[] = [];
  for (let i = 0; i < 30; i++) codes.push((await app.inject({ url: '/v1/accounts/x' })).statusCode);
  assert.ok(ledgerHits <= 12, `ledger was called ${ledgerHits} times for 30 requests`);
  assert.equal(codes[0], 502, 'upstream 500 after retries → 502 Bad Gateway');
  assert.equal(codes.at(-1), 503, 'then the open circuit answers 503');

  const started = performance.now();
  await app.inject({ url: '/v1/accounts/x' });
  assert.ok(performance.now() - started < 20, 'open circuit answers in milliseconds');
});

test('a hanging ledger is cut off by the timeout: 504, not a stuck request', async () => {
  behaviour = async () => { await sleep(3000); return { status: 200, body: {} }; };
  const started = performance.now();
  const res = await gateway({ timeoutMs: 200, budgetMs: 700 }).inject({ url: '/v1/accounts/x' });
  const ms = performance.now() - started;
  assert.equal(res.statusCode, 504);
  assert.ok(ms < 1000, `took ${ms} ms; retries must stay inside the 700 ms budget`);
});

test('POST /v1/transfers is retried safely because it carries an idempotency key', async () => {
  const keys: unknown[] = [];
  behaviour = async (req) => {
    keys.push(req.headers['idempotency-key']);
    return keys.length === 1 ? { status: 503, body: {} } : { status: 201, body: { id: 't1', status: 'COMPLETED' } };
  };
  const res = await gateway().inject({ method: 'POST', url: '/v1/transfers', headers: { 'idempotency-key': 'key-retry-1' }, payload: { a: 1 } });
  assert.equal(res.statusCode, 201);
  assert.deepEqual(keys, ['key-retry-1', 'key-retry-1']);
});

test('POST /v1/accounts is NOT retried (no idempotency key: a retry could create two accounts)', async () => {
  behaviour = async () => ({ status: 503, body: {} });
  const res = await gateway().inject({ method: 'POST', url: '/v1/accounts', payload: { owner: 'x' } });
  assert.equal(res.statusCode, 503);
  assert.equal(ledgerHits, 1);
});

test('load shedding: beyond maxInFlight requests get an immediate 503', async () => {
  behaviour = async () => { await sleep(150); return { status: 200, body: {} }; };
  const app = gateway({ maxInFlight: 3 });
  const codes = (await Promise.all(Array.from({ length: 10 }, () => app.inject({ url: '/v1/accounts/x' })))).map((r) => r.statusCode);
  assert.equal(codes.filter((c) => c === 200).length, 3);
  assert.equal(codes.filter((c) => c === 503).length, 7);
});

test('rate limiting returns 429 with Retry-After', async () => {
  behaviour = async () => ({ status: 200, body: {} });
  const app = gateway({ capacity: 2 });
  const res = [];
  for (let i = 0; i < 3; i++) res.push(await app.inject({ url: '/v1/accounts/x', headers: { 'x-api-key': 'k' } }));
  assert.deepEqual(res.map((r) => r.statusCode), [200, 200, 429]);
  assert.ok(Number(res[2]!.headers['retry-after']) >= 1);
});

test('overview: two backend calls in parallel, cached, and concurrent misses coalesced', async () => {
  behaviour = async (req) => {
    await sleep(50);
    return req.url.includes('/entries') ? { status: 200, body: { items: [{ id: 1 }] } } : { status: 200, body: { id: 'acc' } };
  };
  const app = gateway();
  const id = randomUUID();
  const started = performance.now();
  const results = await Promise.all(Array.from({ length: 20 }, () => app.inject({ url: `/v1/accounts/${id}/overview` })));
  const ms = performance.now() - started;
  assert.ok(results.every((r) => r.statusCode === 200 && r.json().account.id === 'acc'));
  assert.equal(ledgerHits, 2, '20 concurrent requests → one account call + one entries call');
  assert.ok(ms < 200, `parallel calls: ~50 ms, not 100 ms+ (took ${Math.round(ms)})`);
  await app.inject({ url: `/v1/accounts/${id}/overview` });
  assert.equal(ledgerHits, 2, 'served from cache');
});

test('health endpoints are never rate limited', async () => {
  const app = gateway({ capacity: 0 });
  assert.equal((await app.inject({ url: '/health/live' })).statusCode, 200);
  assert.match((await app.inject({ url: '/metrics' })).body, /http_server_duration_seconds/);
});
