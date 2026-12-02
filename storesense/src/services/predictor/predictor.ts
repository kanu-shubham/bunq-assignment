import type { CleanReading } from "../../domain/types.js";

export const MODEL_VERSION = "duty-trend-v1";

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

export const roundFeatures = (f: Features): Features => ({ dutyCycle: Math.round(f.dutyCycle * 1000) / 1000, tempTrend: Math.round(f.tempTrend * 1000) / 1000 });
