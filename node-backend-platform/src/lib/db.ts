import pg from 'pg';
import { config } from './config.ts';
import { logger } from './logger.ts';

// Postgres returns BIGINT as a string (it can exceed Number.MAX_SAFE_INTEGER).
// Our amounts are cents and stay far below 2^53, so parse them as numbers.
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number.parseInt(v, 10));

/**
 * One pool per process. A pool reuses a fixed number of connections: opening a
 * Postgres connection costs a few ms and a server process, so never connect per request.
 * Pool size x number of instances must stay below the server's max_connections.
 */
export function createPool(connectionString = config.databaseUrl, max = config.dbPoolSize): pg.Pool {
  const pool = new pg.Pool({
    connectionString,
    max,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 2_000,   // fail fast when the pool is exhausted
    statement_timeout: 5_000,         // no query may run forever
  });
  pool.on('error', (err) => logger.error({ err }, 'idle database client error'));
  return pool;
}

const RETRYABLE = new Set([
  '40001', // serialization_failure
  '40P01', // deadlock_detected
]);

export type Tx = pg.PoolClient;

/**
 * Runs fn in a transaction: BEGIN, fn, COMMIT, or ROLLBACK on error.
 * Deadlocks and serialization failures are safe to retry because the whole
 * transaction was rolled back, so it is retried with a small random delay.
 */
export async function withTransaction<T>(pool: pg.Pool, fn: (tx: Tx) => Promise<T>, maxAttempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const result = await fn(client);
      await client.query('COMMIT');
      return result;
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      const code = (err as { code?: string }).code;
      if (code && RETRYABLE.has(code) && attempt < maxAttempts) {
        logger.warn({ code, attempt }, 'retrying transaction');
        await new Promise((r) => setTimeout(r, Math.random() * 20 * attempt));
        continue;
      }
      throw err;
    } finally {
      client.release();
    }
  }
}

export function isUniqueViolation(err: unknown, constraint?: string): boolean {
  const e = err as { code?: string; constraint?: string };
  return e.code === '23505' && (constraint === undefined || e.constraint === constraint);
}
