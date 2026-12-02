import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
import { Bulkhead, BulkheadFullError, mapLimit } from '../../src/lib/resilience/bulkhead.ts';
import { SingleFlight } from '../../src/lib/resilience/singleflight.ts';
import { hedged } from '../../src/lib/resilience/hedge.ts';
import { TimeoutError, withTimeout } from '../../src/lib/resilience/timeout.ts';

test('bulkhead never runs more than maxConcurrent at once', async () => {
  const bulkhead = new Bulkhead({ maxConcurrent: 3, maxQueue: 100 });
  let running = 0;
  let peak = 0;
  await Promise.all(Array.from({ length: 20 }, () => bulkhead.run(async () => {
    peak = Math.max(peak, ++running);
    await sleep(5);
    running--;
  })));
  assert.equal(peak, 3);
});

test('bulkhead sheds load when the queue is full', async () => {
  const bulkhead = new Bulkhead({ maxConcurrent: 2, maxQueue: 1 });
  const results = await Promise.allSettled(Array.from({ length: 5 }, () => bulkhead.run(() => sleep(10))));
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 3);
  const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected');
  assert.equal(rejected.length, 2);
  assert.ok(rejected.every((r) => r.reason instanceof BulkheadFullError));
});

test('mapLimit keeps order and limits concurrency', async () => {
  let running = 0;
  let peak = 0;
  const out = await mapLimit([5, 1, 4, 2, 3], 2, async (n) => {
    peak = Math.max(peak, ++running);
    await sleep(n);
    running--;
    return n * 10;
  });
  assert.deepEqual(out, [50, 10, 40, 20, 30]);
  assert.equal(peak, 2);
});

test('singleflight runs one call for many concurrent requests of the same key', async () => {
  const flight = new SingleFlight<number>();
  let calls = 0;
  const results = await Promise.all(Array.from({ length: 100 }, () => flight.do('k', async () => {
    calls++;
    await sleep(10);
    return 42;
  })));
  assert.equal(calls, 1);
  assert.ok(results.every((r) => r === 42));
  assert.equal(flight.size, 0, 'entry removed after completion');
});

test('singleflight shares failures too, and the next call retries', async () => {
  const flight = new SingleFlight<number>();
  const results = await Promise.allSettled([1, 2, 3].map(() => flight.do('k', async () => { throw new Error('boom'); })));
  assert.ok(results.every((r) => r.status === 'rejected'));
  assert.equal(await flight.do('k', async () => 7), 7);
});

test('timeout rejects slow work and aborts its signal', async () => {
  let aborted = false;
  await assert.rejects(withTimeout(async (signal) => {
    signal.addEventListener('abort', () => { aborted = true; });
    await sleep(200);
  }, 20), TimeoutError);
  assert.equal(aborted, true);
});

test('timeout returns fast results unchanged', async () => {
  assert.equal(await withTimeout(async () => 'fast', 100), 'fast');
});

test('hedged: a slow first attempt is beaten by the hedge, and the loser is aborted', async () => {
  let firstAborted = false;
  const started = Date.now();
  const result = await hedged(async (signal, attempt) => {
    if (attempt === 0) {
      signal.addEventListener('abort', () => { firstAborted = true; });
      await sleep(300);
      return 'slow';
    }
    await sleep(5);
    return 'hedge';
  }, { delayMs: 20 });
  assert.equal(result, 'hedge');
  assert.ok(Date.now() - started < 150, 'answered by the hedge, not after 300 ms');
  assert.equal(firstAborted, true);
});

test('hedged: no hedge is sent when the first attempt is fast', async () => {
  let attempts = 0;
  await hedged(async () => { attempts++; return 'ok'; }, { delayMs: 50 });
  await sleep(80);
  assert.equal(attempts, 1);
});

test('hedged: rejects only when every attempt failed', async () => {
  let attempts = 0;
  await assert.rejects(hedged(async () => { attempts++; throw new Error('down'); }, { delayMs: 10, maxHedges: 2 }), /down/);
  assert.equal(attempts, 3);
});
