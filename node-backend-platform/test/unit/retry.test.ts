import { test } from 'node:test';
import assert from 'node:assert/strict';
import { backoffDelay, retry } from '../../src/lib/resilience/retry.ts';
import { runWithContext } from '../../src/lib/context.ts';

const noSleep = async () => {};

test('backoff doubles the cap each attempt and never exceeds max', () => {
  const max = () => 0.999999; // largest possible jitter
  assert.equal(backoffDelay(1, 100, 1000, max), 99);
  assert.equal(backoffDelay(2, 100, 1000, max), 199);
  assert.equal(backoffDelay(3, 100, 1000, max), 399);
  assert.equal(backoffDelay(10, 100, 1000, max), 999);
});

test('full jitter spreads delays between 0 and the cap', () => {
  const delays = Array.from({ length: 1000 }, () => backoffDelay(4, 100, 10_000));
  assert.ok(Math.min(...delays) < 100 && Math.max(...delays) > 700, 'delays should spread over [0, 800)');
});

test('retries until success', async () => {
  let calls = 0;
  const result = await retry(async () => {
    calls++;
    if (calls < 3) throw new Error('flaky');
    return 'ok';
  }, { attempts: 5, baseMs: 10, maxMs: 100, sleep: noSleep });
  assert.equal(result, 'ok');
  assert.equal(calls, 3);
});

test('gives up after the last attempt with the last error', async () => {
  let calls = 0;
  await assert.rejects(retry(async () => { calls++; throw new Error(`fail ${calls}`); },
    { attempts: 3, baseMs: 1, maxMs: 1, sleep: noSleep }), /fail 3/);
  assert.equal(calls, 3);
});

test('does not retry errors that are not retryable', async () => {
  let calls = 0;
  await assert.rejects(retry(async () => { calls++; throw new Error('400 bad request'); },
    { attempts: 5, baseMs: 1, maxMs: 1, sleep: noSleep, isRetryable: () => false }));
  assert.equal(calls, 1);
});

test('uses the server Retry-After hint when present', async () => {
  const slept: number[] = [];
  let calls = 0;
  await retry(async () => {
    if (++calls === 1) throw Object.assign(new Error('429'), { retryAfterMs: 1234 });
    return 'ok';
  }, { attempts: 2, baseMs: 1, maxMs: 1, sleep: async (ms) => { slept.push(ms); } });
  assert.deepEqual(slept, [1234]);
});

test('stops retrying when the request deadline would pass', async () => {
  let calls = 0;
  await runWithContext({ requestId: 't', deadline: Date.now() + 50 }, async () => {
    await assert.rejects(retry(async () => { calls++; throw new Error('down'); },
      { attempts: 10, baseMs: 1000, maxMs: 1000, random: () => 0.5, sleep: noSleep }));
  });
  assert.equal(calls, 1, 'a 500 ms backoff does not fit in a 50 ms budget');
});
