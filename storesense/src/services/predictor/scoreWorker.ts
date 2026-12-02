import { serveWorker } from "../../platform/concurrency/workerPool.js";
import { unpackWindow, type Packed } from "./packing.js";
import { features, roundFeatures, score } from "./predictor.js";

/**
 * Runs inside a worker thread. Receives packed windows (a transferred
 * Float64Array) and returns one score per device. A real model (ONNX,
 * TensorFlow.js, a gradient-boosted tree) would be loaded here once and
 * reused: inference is the classic CPU-bound job.
 */
export type ScoreResult = Array<{ deviceId: string; storeId: string; dutyCycle: number; tempTrend: number; risk: number }>;

export function scorePacked(p: Packed): ScoreResult {
  const out: ScoreResult = [];
  for (let i = 0; i < p.ids.length; i++) {
    const f = features(unpackWindow(p, i));
    if (f) out.push({ deviceId: p.ids[i]!, storeId: p.stores[i]!, ...roundFeatures(f), risk: score(f) });
  }
  return out;
}

if (!(await import("node:worker_threads")).isMainThread) await serveWorker<Packed, ScoreResult>(scorePacked);
