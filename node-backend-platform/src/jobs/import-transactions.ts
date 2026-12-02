process.env.SERVICE_NAME ??= 'import-job';
import { createReadStream, createWriteStream } from 'node:fs';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { from as copyFrom } from 'pg-copy-streams';
import { createPool } from '../lib/db.ts';
import { LineSplitter, parseLine } from './csv.ts';

/**
 * Bulk-loads a large CSV into Postgres in CONSTANT memory.
 *
 *   file ──▶ LineSplitter ──▶ Validator ──▶ COPY ... FROM STDIN
 *                                 └──▶ rejects file (bad rows + reason)
 *
 * - Streams: only a few chunks are in memory at any time, whatever the file size.
 * - pipeline(): wires backpressure end to end (if Postgres is slow, file reading
 *   pauses) and destroys every stream if any one fails.
 * - COPY instead of INSERT: one command streams all rows. Typically 10-50x faster
 *   than row-by-row inserts, which pay a network round trip and parse per row.
 * - Load first, index afterwards: building an index once is far cheaper than
 *   updating it for every inserted row.
 *
 * Usage: node src/jobs/import-transactions.ts [file=data/transactions.csv]
 */
const file = process.argv[2] ?? 'data/transactions.csv';
const pool = createPool(undefined, 2);

class Validator extends Transform {
  accepted = 0;
  rejected = 0;
  private first = true;
  private readonly rejects = createWriteStream(`${file}.rejects`);

  constructor() {
    super({ writableObjectMode: true });
  }

  override _transform(line: string, _enc: BufferEncoding, done: TransformCallback): void {
    if (this.first) { this.first = false; return done(); } // header
    const row = parseLine(line);
    if (typeof row === 'string') {
      this.rejected++;
      this.rejects.write(`${row}\t${line}\n`);
      return done();
    }
    this.accepted++;
    done(null, `${row.id},${row.accountId},${row.counterparty},${row.amountCents},${row.currency},${row.bookedAt}\n`);
  }

  override _flush(done: TransformCallback): void {
    this.rejects.end(done);
  }
}

const client = await pool.connect();
try {
  // The pool's 5 s statement_timeout protects API requests. A bulk load is a different
  // workload: lift the limit for THIS session only. (The first run of this job died
  // at row 463,828 because of exactly this.)
  await client.query('set statement_timeout = 0');
  await client.query('drop index if exists imported_transactions_account_idx');
  await client.query('truncate imported_transactions');
  const validator = new Validator();
  const started = performance.now();
  let peakRss = 0;
  const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 50);

  await pipeline(
    createReadStream(file, { highWaterMark: 256 * 1024 }),
    new LineSplitter(),
    validator,
    client.query(copyFrom('COPY imported_transactions (id, account_id, counterparty, amount_cents, currency, booked_at) FROM STDIN WITH (FORMAT csv)')),
  );
  clearInterval(sampler);
  const loadS = (performance.now() - started) / 1000;

  const idxStart = performance.now();
  await client.query('create index imported_transactions_account_idx on imported_transactions (account_id, booked_at)');
  await client.query('analyze imported_transactions');
  const idxS = (performance.now() - idxStart) / 1000;

  console.log(`Loaded ${validator.accepted.toLocaleString()} rows in ${loadS.toFixed(1)} s ` +
    `(${Math.round(validator.accepted / loadS).toLocaleString()} rows/s), peak memory ${Math.round(peakRss / 1e6)} MB`);
  console.log(`Rejected ${validator.rejected} invalid rows → ${file}.rejects`);
  console.log(`Built index afterwards in ${idxS.toFixed(1)} s`);
} finally {
  client.release();
  await pool.end();
}
