import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Logger } from "../log.js";
import { checkout, type Pool } from "./pool.js";

const DIR = fileURLToPath(new URL("../../../migrations/", import.meta.url));
const LOCK_ID = 7_301_984; // arbitrary constant shared by every instance

/**
 * Forward-only SQL migrations, safe to run from N replicas starting at once:
 * a Postgres advisory lock makes exactly one instance migrate while the
 * others wait, then they all see the schema as already applied. That's a
 * distributed mutex with no extra infrastructure.
 */
export async function migrate(pool: Pool, log: Logger) {
  const { client, release } = await checkout(pool);
  try {
    await client.query("SELECT pg_advisory_lock($1)", [LOCK_ID]);
    await client.query("CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())");
    const done = new Set((await client.query<{ name: string }>("SELECT name FROM schema_migrations")).rows.map(r => r.name));
    const files = (await readdir(DIR)).filter(f => f.endsWith(".sql")).sort();
    for (const f of files) {
      if (done.has(f)) continue;
      const sql = await readFile(DIR + f, "utf8");
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query("INSERT INTO schema_migrations(name) VALUES ($1)", [f]);
        await client.query("COMMIT");
        log.info("migration applied", { migration: f });
      } catch (err) {
        await client.query("ROLLBACK");
        throw new Error(`migration ${f} failed`, { cause: err });
      }
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock($1)", [LOCK_ID]).catch(() => {});
    release();
  }
}
