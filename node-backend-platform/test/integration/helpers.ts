import pg from 'pg';
import { createPool } from '../../src/lib/db.ts';
import { migrate } from '../../src/scripts/migrate.ts';

export const TEST_DB_URL = process.env.TEST_DATABASE_URL ?? 'postgres://postgres@localhost:5432/platform_test';

/** Creates the test database if needed, migrates it, and returns a pool. */
export async function setupDb(): Promise<pg.Pool> {
  const url = new URL(TEST_DB_URL);
  const dbName = url.pathname.slice(1);
  url.pathname = '/postgres';
  const admin = new pg.Client({ connectionString: url.toString() });
  await admin.connect();
  const { rowCount } = await admin.query('select 1 from pg_database where datname = $1', [dbName]);
  if (!rowCount) await admin.query(`create database "${dbName}"`);
  await admin.end();
  await migrate(TEST_DB_URL);
  const pool = createPool(TEST_DB_URL, 30);
  await truncate(pool);
  return pool;
}

export async function truncate(pool: pg.Pool): Promise<void> {
  await pool.query('truncate notifications, processed_events, outbox, ledger_entries, transfers, accounts restart identity cascade');
}

/** Records what would have been sent to Kafka. */
export function fakeProducer(delayMs = 0) {
  const sent: Array<{ topic: string; messages: Array<{ key?: unknown; value: unknown; headers?: Record<string, unknown> }> }> = [];
  const producer = {
    sent,
    async send(record: (typeof sent)[number]) {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      sent.push(record);
    },
    async sendBatch(batch: { topicMessages: typeof sent }) {
      if (delayMs) await new Promise((r) => setTimeout(r, delayMs));
      sent.push(...batch.topicMessages);
    },
  };
  return producer;
}
