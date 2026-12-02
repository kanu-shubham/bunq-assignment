import { pbkdf2, pbkdf2Sync } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { promisify } from 'node:util';
import { Worker } from 'node:worker_threads';

/**
 * THE EVENT LOOP: why one slow synchronous function hurts EVERY user of a Node server.
 *
 * Node runs JavaScript on one thread. While a function runs, nothing else can:
 * no other request, no timer, no I/O callback. We measure "event-loop delay" (how
 * late timers fire) while doing the same CPU work three ways.
 *
 * Run: node src/learn/01-event-loop.ts
 */
const pbkdf2Async = promisify(pbkdf2);
const WORK = 8; // password hashes, ~25 ms each

/**
 * A timer that should tick every 5 ms. The longest gap between ticks, minus 5 ms, is
 * the longest time the event loop could not run anything else: in a server, the
 * extra wait every other request would have suffered.
 */
async function measure(label: string, work: () => Promise<void>) {
  let last = performance.now();
  let maxGap = 0;
  const ticker = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last - 5);
    last = now;
  }, 5);
  await sleep(20); // let the ticker settle
  const started = performance.now();
  await work();
  const took = performance.now() - started;
  await sleep(20); // let a blocked ticker fire once so the gap is recorded
  clearInterval(ticker);
  console.log(`${label.padEnd(40)} took ${Math.round(took).toString().padStart(4)} ms, ` +
    `event loop blocked up to ${Math.round(maxGap).toString().padStart(4)} ms`);
}

console.log(`Hashing ${WORK} passwords (pbkdf2, 100k iterations):\n`);

await measure('1. pbkdf2Sync on the main thread', async () => {
  for (let i = 0; i < WORK; i++) pbkdf2Sync('secret', 'salt', 100_000, 64, 'sha512');
});

await measure('2. async pbkdf2 (libuv thread pool)', async () => {
  await Promise.all(Array.from({ length: WORK }, () => pbkdf2Async('secret', 'salt', 100_000, 64, 'sha512')));
});

await measure('3. your own CPU work in a worker thread', async () => {
  const code = `const { pbkdf2Sync } = require('node:crypto'); const { parentPort } = require('node:worker_threads');
    for (let i = 0; i < ${WORK}; i++) pbkdf2Sync('secret', 'salt', 100000, 64, 'sha512'); parentPort.postMessage('done');`;
  await new Promise((resolve) => new Worker(code, { eval: true }).once('message', resolve));
});

console.log(`
1 blocks the loop for the whole run: a server would answer NO request meanwhile.
2 runs on libuv's thread pool (4 threads by default, UV_THREADPOOL_SIZE): the loop stays free
  and 4 hashes run in parallel. fs, dns.lookup, crypto and zlib use this pool.
3 is the tool for your own CPU-heavy code (parsing, image work, big JSON): a worker thread.
Rule: never do long synchronous work in a request handler.`);
