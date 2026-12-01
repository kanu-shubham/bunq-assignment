import { randomUUID } from "node:crypto";
import type { Bus } from "../bus/Bus.js";
import type { Config } from "../config.js";
import { TOPICS } from "../domain/topics.js";
import type { CleanReading, Prediction, WorkOrder } from "../domain/types.js";

const WINDOW = 60;               // readings per device (~2 min at demo speed; 6 h windows in prod)
const MODEL_VERSION = "duty-trend-v1";

export interface Features { dutyCycle: number; tempTrend: number }

/** Rolling features. In the case study this is Flink SQL HOP windows; same contract here. */
export function features(win: Pick<CleanReading, "ts" | "tempC" | "compressorOn">[]): Features | null {
  const pts = win.filter(r => r.tempC !== null && r.compressorOn !== null);
  if (pts.length < 10) return null;
  const dutyCycle = pts.filter(r => r.compressorOn).length / pts.length;
  // least-squares slope of temp over time, in °C per minute
  const t0 = pts[0]!.ts;
  const xs = pts.map(p => (p.ts - t0) / 60_000), ys = pts.map(p => p.tempC!);
  const mx = avg(xs), my = avg(ys);
  const den = xs.reduce((s, x) => s + (x - mx) ** 2, 0);
  const tempTrend = den === 0 ? 0 : xs.reduce((s, x, i) => s + (x - mx) * (ys[i]! - my), 0) / den;
  return { dutyCycle, tempTrend };
}

/** A compressor that runs a growing share of the time to hold temperature is failing. */
export function score(f: Features): number {
  const z = 10 * (f.dutyCycle - 0.72) + 4 * Math.max(-1, Math.min(1, f.tempTrend));
  return Math.round((1 / (1 + Math.exp(-z))) * 1000) / 1000;
}
const avg = (a: number[]) => a.reduce((s, x) => s + x, 0) / a.length;

/**
 * telemetry.clean -> maintenance.predictions -> maintenance.workorders.
 * A work order opens when risk stays above the threshold for N windows in a row,
 * and there is at most one open per device (idempotent, keyed by deviceId in a compacted topic).
 */
export class Predictor {
  private windows = new Map<string, CleanReading[]>();
  private highStreak = new Map<string, number>();
  private lowStreak = new Map<string, number>();
  private open = new Map<string, WorkOrder>();
  private timer?: NodeJS.Timeout;

  constructor(private bus: Bus, private cfg: Config) {}

  async start() {
    await this.bus.subscribe<CleanReading>(TOPICS.telemetryClean.name, "predictor", m => {
      const r = m.value;
      if (!r || r.compressorOn === null) return; // only refrigeration/HVAC
      const w = this.windows.get(r.deviceId) ?? [];
      w.push(r);
      if (w.length > WINDOW) w.shift();
      this.windows.set(r.deviceId, w);
    });
    this.timer = setInterval(() => void this.scoreAll(), this.cfg.predictionEveryMs);
  }
  stop() { clearInterval(this.timer); }

  private async scoreAll() {
    const now = Date.now();
    for (const [deviceId, w] of this.windows) {
      const f = features(w);
      if (!f) continue;
      const p: Prediction = { deviceId, storeId: w[0]!.storeId, ts: now, ...round(f), risk: score(f), modelVersion: MODEL_VERSION };
      await this.bus.publish(TOPICS.predictions.name, { key: deviceId, value: p });
      await this.workOrders(p);
    }
  }

  private async workOrders(p: Prediction) {
    const high = p.risk >= this.cfg.riskWorkOrderThreshold;
    this.highStreak.set(p.deviceId, high ? (this.highStreak.get(p.deviceId) ?? 0) + 1 : 0);
    this.lowStreak.set(p.deviceId, p.risk < 0.3 ? (this.lowStreak.get(p.deviceId) ?? 0) + 1 : 0);

    const existing = this.open.get(p.deviceId);
    if (!existing && this.highStreak.get(p.deviceId)! >= this.cfg.riskWindowsForWorkOrder) {
      const wo: WorkOrder = { workOrderId: `WO-${randomUUID().slice(0, 8).toUpperCase()}`, deviceId: p.deviceId, storeId: p.storeId, openedAt: p.ts, risk: p.risk, status: "OPEN" };
      this.open.set(p.deviceId, wo);
      await this.bus.publish(TOPICS.workOrders.name, { key: p.deviceId, value: wo });
    } else if (existing && this.lowStreak.get(p.deviceId)! >= this.cfg.riskWindowsForWorkOrder) {
      this.open.delete(p.deviceId);
      await this.bus.publish(TOPICS.workOrders.name, { key: p.deviceId, value: { ...existing, status: "CLOSED" } });
    }
  }
}
const round = (f: Features): Features => ({ dutyCycle: Math.round(f.dutyCycle * 1000) / 1000, tempTrend: Math.round(f.tempTrend * 1000) / 1000 });
