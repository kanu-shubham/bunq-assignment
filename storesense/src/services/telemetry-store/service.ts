import { retry } from "../../platform/resilience/retry.js";
import type { Runtime, ServiceModule } from "../../runtime.js";
import { TOPICS } from "../../domain/topics.js";
import type { CleanReading } from "../../domain/types.js";

const TRANSIENT = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "57P01", "57P03", "53300", "40001", "40P01"]);

/**
 * telemetry.clean -> Postgres (partitioned raw table + 1-minute rollups).
 *
 * The sink is where "large-scale data" meets "distributed systems":
 *  - batches of up to SINK_BATCH_SIZE rows per statement (unnest arrays);
 *  - idempotent writes, so Kafka redelivery is harmless (see TelemetryRepo);
 *  - backpressure for free: if the DB is slow or down, the handler doesn't
 *    return, offsets aren't committed, the consumer stops fetching, and lag
 *    grows in Kafka (which is built to hold it) instead of memory growing here;
 *  - transient DB errors are retried with jittered backoff; anything else
 *    throws and the bus retries the whole batch later.
 */
export const telemetryStoreService: ServiceModule = {
  name: "telemetry-store",
  async start(rt: Runtime) {
    const [bus, repos] = await Promise.all([rt.bus(), rt.repos()]);
    const log = rt.log.child({ component: "telemetry-store" });
    const rows = rt.metrics.counter("telemetry_store_rows_total", "Rows written, by outcome");
    const batchSecs = rt.metrics.histogram("telemetry_store_batch_seconds", "Batch insert latency");
    const batchSize = rt.metrics.histogram("telemetry_store_batch_size", "Rows per insert", [1, 10, 50, 100, 250, 500, 1000, 2000]);

    const maintain = async () => {
      try {
        const r = await repos.telemetry.maintainPartitions(rt.cfg.TELEMETRY_RETENTION_DAYS);
        if (r.created.length || r.dropped.length) log.info("partitions maintained", r);
        if (r.failed?.length) log.error("some partitions could not be created", { failed: r.failed });
      } catch (err) { log.error("partition maintenance failed", { err }); }
    };
    await maintain(); // today's and tomorrow's partitions exist before the first insert
    const timer = setInterval(maintain, 3_600_000);
    rt.lifecycle.onShutdown("partition-maintenance", () => clearInterval(timer));

    await bus.subscribeBatch<CleanReading>(TOPICS.telemetryClean.name, "telemetry-store", async batch => {
      const readings = batch.map(m => m.value).filter((v): v is CleanReading => v !== null);
      if (!readings.length) return;
      const stop = batchSecs.startTimer();
      const { inserted } = await retry(() => repos.telemetry.insertBatch(readings), {
        retries: 5, baseMs: 200, maxMs: 5_000,
        isRetryable: e => TRANSIENT.has((e as { code?: string }).code ?? ""),
        onRetry: (err, attempt, delay) => log.warn("insert failed, retrying", { attempt, delayMs: Math.round(delay), err }),
      });
      stop();
      batchSize.observe(readings.length);
      rows.inc({ result: "inserted" }, inserted);
      rows.inc({ result: "duplicate" }, readings.length - inserted);
    }, { maxBatch: rt.cfg.SINK_BATCH_SIZE });
    await rt.serveOps("telemetry-store");
  },
};
