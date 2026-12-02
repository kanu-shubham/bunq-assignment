import { setTimeout as sleep } from 'node:timers/promises';
import { mapLimit } from '../lib/resilience/bulkhead.ts';

/**
 * CONCURRENCY WITH PROMISES: the same 20 "API calls" (100 ms each), four ways.
 * Run: node src/learn/02-promise-concurrency.ts
 */
const call = async (i: number) => { await sleep(100); if (i === 13) throw new Error(`call ${i} failed`); return i; };
const ids = Array.from({ length: 20 }, (_, i) => i);

async function time(label: string, fn: () => Promise<unknown>) {
  const started = performance.now();
  let outcome = 'ok';
  try { await fn(); } catch (err) { outcome = `threw: ${(err as Error).message}`; }
  console.log(`${label.padEnd(46)} ${Math.round(performance.now() - started).toString().padStart(5)} ms  ${outcome}`);
}

await time('1. await in a for loop (sequential)', async () => {
  for (const i of ids) await call(i).catch(() => {}); // each waits for the previous one
});
await time('2. Promise.all (all at once)', () => Promise.all(ids.map(call)));
await time('3. Promise.allSettled (all at once, keep failures)', async () => {
  const results = await Promise.allSettled(ids.map(call));
  const failed = results.filter((r) => r.status === 'rejected').length;
  if (failed !== 1) throw new Error('expected 1 failure');
});
await time('4. mapLimit, 5 at a time', () => mapLimit(ids, 5, (i) => call(i).catch(() => null)));

console.log(`
1 is the most common performance bug in Node code: independent calls awaited one by one.
2 is fastest but fails as a whole on the first error, and fires everything at once:
  20 is fine, 20,000 would exhaust sockets or get you rate limited.
3 waits for all and reports each result separately: good for "notify everyone".
4 bounds concurrency: the right default for large batches against a real service.`);
