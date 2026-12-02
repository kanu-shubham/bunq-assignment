import { createWriteStream } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { CSV_HEADER } from './csv.ts';

/**
 * Generates N transactions as CSV without ever holding them all in memory.
 *
 * Readable.from(generator) + pipeline = BACKPRESSURE: the generator only produces
 * the next row when the file stream has room. Writing in a plain loop with
 * stream.write() and ignoring its return value would buffer gigabytes in memory.
 *
 * The data is skewed like real banking data: a few accounts (merchants) have most
 * transactions. Every 50,000th row is deliberately broken to exercise validation.
 *
 * Usage: node src/jobs/generate-transactions.ts [rows=1000000] [file=data/transactions.csv]
 */
const rows = Number(process.argv[2] ?? 1_000_000);
const file = process.argv[3] ?? 'data/transactions.csv';
const ACCOUNTS = 10_000;

function* generate(): Generator<string> {
  let seed = 7;
  const rand = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const start = Date.parse('2026-01-01T00:00:00Z');
  yield CSV_HEADER + '\n';
  for (let i = 1; i <= rows; i++) {
    if (i % 50_000 === 0) { yield `${i},broken-row\n`; continue; }
    const account = Math.floor(ACCOUNTS * rand() ** 3);      // cubic skew: low ids are hot
    const counterparty = Math.floor(ACCOUNTS * rand());
    const amount = Math.round((rand() < 0.7 ? -1 : 1) * (100 + rand() * 50_000));
    const bookedAt = new Date(start + Math.floor(rand() * 300 * 86_400_000)).toISOString();
    yield `${i},acct-${account},acct-${counterparty},${amount},EUR,${bookedAt}\n`;
  }
}

await mkdir(dirname(file), { recursive: true });
const started = performance.now();
let peakRss = 0;
const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 50);
await pipeline(Readable.from(generate()), createWriteStream(file));
clearInterval(sampler);
const s = (performance.now() - started) / 1000;
console.log(`Wrote ${rows.toLocaleString()} rows to ${file} in ${s.toFixed(1)} s ` +
  `(${Math.round(rows / s).toLocaleString()} rows/s, peak memory ${Math.round(peakRss / 1e6)} MB)`);
