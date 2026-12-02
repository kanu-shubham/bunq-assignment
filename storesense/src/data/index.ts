import type { AppConfig } from "../platform/config.js";
import { migrate } from "../platform/db/migrate.js";
import { createPool } from "../platform/db/pool.js";
import type { Logger } from "../platform/log.js";
import type { Registry } from "../platform/metrics.js";
import { createMemoryRepos } from "./memory/index.js";
import { pgCommandRepo, pgOutboxRepo } from "./pg/commands.js";
import { pgDeviceRepo } from "./pg/devices.js";
import { pgTelemetryRepo } from "./pg/telemetry.js";
import type { Repos } from "./types.js";

/** Postgres when DATABASE_URL is set, otherwise in-memory. Migrations run at startup (advisory-locked). */
export async function createRepos(cfg: Pick<AppConfig, "DATABASE_URL">, name: string, log: Logger, metrics: Registry): Promise<Repos> {
  if (!cfg.DATABASE_URL) return createMemoryRepos();
  const pool = createPool(cfg.DATABASE_URL, { name, max: 10, log, metrics });
  await migrate(pool, log);
  const outbox = pgOutboxRepo(pool, cfg.DATABASE_URL, log);
  return {
    kind: "postgres",
    devices: pgDeviceRepo(pool),
    commands: pgCommandRepo(pool),
    outbox,
    telemetry: pgTelemetryRepo(pool),
    close: async () => { await outbox.close(); await pool.end(); },
  };
}
export * from "./types.js";
