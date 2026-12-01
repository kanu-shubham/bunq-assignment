import type { Bus, BusMessage } from "../bus/Bus.js";
import { TOPICS } from "../domain/topics.js";
import { RawReading, type CleanReading } from "../domain/types.js";
import { LruSet } from "./lru.js";

export interface DlqRecord { deviceId: string; reason: string; payload: string; ts: number }

/** Pure transformation, kept separate from I/O so it is trivially unit-testable. */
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
const safeJson = (s: unknown): unknown => {
  if (typeof s !== "string") return null;
  try { return JSON.parse(s); } catch { return null; }
};

/**
 * telemetry.raw -> telemetry.clean | telemetry.dlq.
 * Each handler awaits its publish before returning, so a reading is in Kafka
 * before its input offset is committed (at-least-once). Duplicates from gateway
 * retries are dropped by eventId; the cache is best-effort (empties on rebalance),
 * which is fine because device state downstream is last-write-wins.
 */
export class Normaliser {
  private seen = new LruSet(200_000);
  duplicates = 0;
  constructor(private bus: Bus) {}

  async start() {
    await this.bus.subscribe<string>(TOPICS.telemetryRaw.name, "normaliser", m => this.handle(m));
  }

  async handle(m: BusMessage<string>) {
    const result = normalise(safeJson(m.value));
    if (!result.ok) {
      const rec: DlqRecord = { deviceId: m.key, reason: result.reason, payload: String(m.value ?? "").slice(0, 300), ts: Date.now() };
      await this.bus.publish(TOPICS.telemetryDlq.name, { key: m.key, value: rec, headers: { ...m.headers, "dlq.reason": result.reason } });
      return;
    }
    const r = result.reading;
    if (this.seen.has(r.eventId)) { this.duplicates++; return; }
    this.seen.add(r.eventId);
    await this.bus.publish(TOPICS.telemetryClean.name, { key: r.deviceId, value: r, timestamp: r.ts });
  }
}
