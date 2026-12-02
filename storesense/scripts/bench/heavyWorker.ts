// Bench-only worker: the real scorer, optionally with extra CPU work per device
// to stand in for a heavier model (SCORE_EXTRA_WORK=1).
import { isMainThread } from "node:worker_threads";
import { serveWorker } from "../../src/platform/concurrency/workerPool.js";
import type { Packed } from "../../src/services/predictor/packing.js";
import { scorePacked as real, type ScoreResult } from "../../src/services/predictor/scoreWorker.js";

const extra = process.env.SCORE_EXTRA_WORK === "1";
export function scorePacked(p: Packed): ScoreResult {
  const out = real(p);
  if (extra) for (let i = 0; i < p.ids.length; i++) { let x = 0; for (let k = 0; k < 4_000; k++) x += Math.sqrt(k * i); if (x < 0) out.pop(); }
  return out;
}
if (!isMainThread) await serveWorker<Packed, ScoreResult>(scorePacked);
