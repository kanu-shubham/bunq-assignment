import type { Bus, BusMessage, PublishInput } from "../../platform/bus/Bus.js";
import type { Registry } from "../../platform/metrics.js";
import { TOPICS } from "../../domain/topics.js";
import { RawReading, type CleanReading } from "../../domain/types.js";
import { LruSet } from "./lru.js";

export interface DlqRecord { deviceId: string; reason: string; payload: string; ts: number }

/** Pure transformation, separate from I/O so it's trivially unit-testable. */
export function normalise(raw: unknown):
  | { ok: true; reading: CleanReading }
  | { ok: false; reason: string } {
  const parsed = RawReading.safeParse(raw);
  if (!parsed.success) {
    const reason = parsed.error.issues.map(i => `${i.path.join(".") || "payload"}: ${i.message}`).join("; ");
    return { ok: false, reason: reason.slice(0, 500) };
  }
  const r = parsed.data;
  const tempC = r.tempC ?? (r.tempF !== undefined ? round2((r.tempF - 32) * 5 / 9) : null);
  return {
    ok: true,
    reading: {
      eventId: r.eventId, deviceId: r.deviceId, storeId: r.storeId, ts: r.ts,
      tempC, powerW: r.powerW ?? null, compressorOn: r.compressorOn ?? null, doorOpen: r.doorOpen ?? null,
    },
  };
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const parse = (v: unknown): unknown => {
  if (typeof v !== "string") return v; // the bus already parsed valid JSON
  try { return JSON.parse(v); } catch { return null; }
};

/**
 * telemetry.raw -> telemetry.clean | telemetry.dlq, in batches.
 *
 * Batch in, batch out: up to 500 raw records become one publish to clean and
 * one to the DLQ, instead of 500 round trips. Offsets for the batch are
 * committed only after both publishes succeed (at-least-once). Duplicates
 * from gateway retries are dropped by eventId; the cache is best-effort
 * (empties on restart/rebalance), which is fine because every consumer
 * downstream is idempotent anyway.
 */
export class Normaliser {
  private seen = new LruSet(500_000);
  private counter;
  private batchSize;
  constructor(private bus: Bus, metrics: Registry) {
    this.counter = metrics.counter("normaliser_records_total", "Raw records by outcome");
    this.batchSize = metrics.histogram("normaliser_batch_size", "Records per batch", [1, 10, 50, 100, 250, 500, 1000]);
  }

  get duplicates() { return this.counter.get({ result: "duplicate" }); }

  async start() {
    await this.bus.subscribeBatch<unknown>(TOPICS.telemetryRaw.name, "normaliser", batch => this.handleBatch(batch), { maxBatch: 500 });
  }

  async handleBatch(batch: BusMessage<unknown>[]) {
    this.batchSize.observe(batch.length);
    const clean: PublishInput<CleanReading>[] = [];
    const dlq: PublishInput<DlqRecord>[] = [];
    const batchIds = new Set<string>();
    for (const m of batch) {
      const tp: Record<string, string> = m.headers.traceparent ? { traceparent: m.headers.traceparent } : {}; // keep each record's trace
      let result = normalise(parse(m.value));
      // Trust boundary: the Kafka key comes from the MQTT topic, which the broker authenticated.
      // The deviceId inside the payload is only the device's claim. If they differ, a device is
      // speaking for another one (or is misconfigured): reject, don't believe the payload.
      if (result.ok && m.key && result.reading.deviceId !== m.key) {
        result = { ok: false, reason: `deviceId ${result.reading.deviceId} does not match authenticated sender ${m.key}` };
      }
      if (!result.ok) {
        const payload = typeof m.value === "string" ? m.value : JSON.stringify(m.value);
        dlq.push({ key: m.key, value: { deviceId: m.key, reason: result.reason, payload: String(payload).slice(0, 300), ts: Date.now() }, headers: { ...tp, "dlq.reason": result.reason } });
        this.counter.inc({ result: "dlq" });
        continue;
      }
      const r = result.reading;
      if (this.seen.has(r.eventId) || batchIds.has(r.eventId)) { this.counter.inc({ result: "duplicate" }); continue; }
      batchIds.add(r.eventId);
      clean.push({ key: r.deviceId, value: r, timestamp: r.ts, headers: tp });
      this.counter.inc({ result: "clean" });
    }
    await Promise.all([
      clean.length ? this.bus.publish(TOPICS.telemetryClean.name, clean) : undefined,
      dlq.length ? this.bus.publish(TOPICS.telemetryDlq.name, dlq) : undefined,
    ]);
    // Only remember ids AFTER the publish succeeded. Marking them first would turn a
    // failed-then-retried batch into "all duplicates" and silently drop real data.
    for (const id of batchIds) this.seen.add(id);
  }
}
