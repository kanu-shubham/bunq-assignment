import pg from "pg";
import type { Logger } from "../log.js";
import type { Registry } from "../metrics.js";

/**
 * One connection pool per process, sized deliberately.
 *
 * Postgres connections are expensive (a process each on the server). 9
 * services x 3 replicas x 20 connections = 540 connections, past most
 * servers' max_connections. Keep pools small (5-10), and in front of large
 * fleets put PgBouncer. A small pool + a queue beats a huge pool: past ~2x
 * CPU cores, more concurrent queries just contend for locks and CPU.
 *
 * statement_timeout is the DB-side deadline: a runaway query is killed by the
 * server even if the client has crashed.
 */
export type Pool = pg.Pool;

export function createPool(url: string, o: { name: string; max?: number; statementTimeoutMs?: number; log: Logger; metrics: Registry }): Pool {
  const pool = new pg.Pool({
    connectionString: url,
    max: o.max ?? 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,          // waiting for a free connection is also a timeout
    application_name: o.name,                // shows up in pg_stat_activity: who's running that query?
    statement_timeout: o.statementTimeoutMs ?? 10_000,
  });
  pool.on("error", err => o.log.error("idle pg client error", { err })); // otherwise it crashes the process
  o.metrics.gauge("db_pool_connections", "Pool connections by state", g => {
    g.set(pool.totalCount, { state: "total" });
    g.set(pool.idleCount, { state: "idle" });
    g.set(pool.waitingCount, { state: "waiting" }); // > 0 for long = pool too small or queries too slow
  });
  return pool;
}

/**
 * Check out a dedicated connection safely.
 *
 * node-postgres only listens for errors on IDLE pooled connections. If the
 * server dies while a connection is checked out (mid-transaction), that
 * client emits 'error' with no listener and Node turns it into an uncaught
 * exception that kills the process. (Found by scripts/chaos.sh db-outage.)
 * So: listen while checked out, and destroy a broken connection on release
 * instead of handing it to the next caller.
 */
export async function checkout(pool: Pool): Promise<{ client: pg.PoolClient; release: (err?: unknown) => void }> {
  const client = await pool.connect();
  let broken: unknown;
  const onError = (err: unknown) => { broken = err; }; // the in-flight query rejects too; callers handle that
  client.on("error", onError);
  return {
    client,
    release: (err?: unknown) => {
      client.off("error", onError);
      const destroy = broken !== undefined || isConnectionError(err);
      client.release(destroy ? (broken instanceof Error ? broken : true) : undefined); // truthy = destroy, don't reuse
    },
  };
}

const isConnectionError = (e: unknown) => {
  const code = (e as { code?: string } | undefined)?.code;
  return !!code && (code.startsWith("57P") || code.startsWith("08") || code === "ECONNRESET" || code === "ECONNREFUSED");
};

const RETRYABLE = new Set(["40001", "40P01"]); // serialization_failure, deadlock_detected

/**
 * Run fn in a transaction. Retries on serialization failures and deadlocks,
 * which are EXPECTED under concurrency at SERIALIZABLE/REPEATABLE READ: the
 * database aborts one of two conflicting transactions and the correct
 * response is to run it again from the start.
 */
export async function withTx<T>(pool: Pool, fn: (c: pg.PoolClient) => Promise<T>, o: { isolation?: "READ COMMITTED" | "REPEATABLE READ" | "SERIALIZABLE"; retries?: number } = {}): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    const { client, release } = await checkout(pool);
    let failure: unknown;
    try {
      await client.query(`BEGIN ISOLATION LEVEL ${o.isolation ?? "READ COMMITTED"}`);
      const result = await fn(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      failure = err;
      await client.query("ROLLBACK").catch(() => {});
      const code = (err as { code?: string }).code;
      if (code && RETRYABLE.has(code) && attempt < (o.retries ?? 3)) continue;
      throw err;
    } finally {
      release(failure);
    }
  }
}
