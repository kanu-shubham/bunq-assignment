import { randomUUID } from "node:crypto";
import { WorkerPool } from "../../platform/concurrency/workerPool.js";
import type { Runtime, ServiceModule } from "../../runtime.js";
import { TOPICS } from "../../domain/topics.js";
import type { CleanReading, Prediction, WorkOrder } from "../../domain/types.js";
import { RegistryView } from "../registry/registryView.js";
import { MODEL_VERSION } from "./predictor.js";
import { pack, WINDOW, type Window } from "./packing.js";
import { scorePacked, type ScoreResult } from "./scoreWorker.js";

const CHUNK = 2_000;      // devices per worker task: big enough to amortise messaging, small enough to spread over cores

/**
 * telemetry.clean -> maintenance.predictions -> maintenance.workorders.
 *
 * The main thread does only cheap work (append to a window). Every few
 * seconds all windows are scored on a worker-thread pool, in parallel chunks,
 * so scoring 50,000 devices never blocks the event loop that keeps consuming.
 * Compare nodejs_eventloop_delay_p99_seconds with PREDICTOR_WORKERS=0 (inline).
 */
export const predictorService: ServiceModule = {
  name: "predictor",
  async start(rt: Runtime) {
    const bus = await rt.bus();
    const log = rt.log.child({ component: "predictor" });
    const cfg = rt.cfg;
    const windows = new Map<string, { storeId: string; w: Window }>();
    const highStreak = new Map<string, number>(), lowStreak = new Map<string, number>(), open = new Map<string, WorkOrder>();
    const scoreSecs = rt.metrics.histogram("predictor_score_cycle_seconds", "Time to score every device once");
    const registry = new RegistryView(bus, rt.viewGroup("predictor-registry"), log);
    rt.lifecycle.addReadinessCheck("registry", () => registry.loaded);
    await registry.start();
    registry.onChange((p, id) => { if (!p) windows.delete(id); }); // device deleted: forget it

    const pool = cfg.PREDICTOR_WORKERS > 0
      ? new WorkerPool<ReturnType<typeof pack>, ScoreResult>(new URL("./scoreWorker" + (import.meta.url.endsWith(".ts") ? ".ts" : ".js"), import.meta.url), { size: cfg.PREDICTOR_WORKERS, taskTimeoutMs: 10_000, maxQueue: 1_000 })
      : null;
    if (pool) rt.lifecycle.onShutdown("predictor-workers", () => pool.close());

    await bus.subscribe<CleanReading>(TOPICS.telemetryClean.name, "predictor", m => {
      const r = m.value;
      if (!r || r.compressorOn === null || !registry.get(r.deviceId)) return; // registered refrigeration/HVAC only
      const e = windows.get(r.deviceId) ?? { storeId: r.storeId, w: [] };
      e.w.push([r.ts, r.tempC, r.compressorOn]);
      if (e.w.length > WINDOW) e.w.shift();
      windows.set(r.deviceId, e);
    });

    const scoreAll = async (): Promise<ScoreResult> => {
      const all = [...windows].map(([deviceId, e]) => ({ deviceId, storeId: e.storeId, w: e.w }));
      if (!pool) return scorePacked(pack(all)); // PREDICTOR_WORKERS=0: inline on the event loop
      const results: Promise<ScoreResult>[] = [];
      for (let i = 0; i < all.length; i += CHUNK) {
        const p = pack(all.slice(i, i + CHUNK));
        results.push(pool.run(p, [p.data.buffer, p.lengths.buffer])); // transfer, don't clone
      }
      return (await Promise.all(results)).flat(); // chunks run on different cores at once
    };

    const workOrders = async (p: Prediction) => {
      const high = p.risk >= cfg.riskWorkOrderThreshold;
      highStreak.set(p.deviceId, high ? (highStreak.get(p.deviceId) ?? 0) + 1 : 0);
      lowStreak.set(p.deviceId, p.risk < 0.3 ? (lowStreak.get(p.deviceId) ?? 0) + 1 : 0);
      const existing = open.get(p.deviceId);
      if (!existing && highStreak.get(p.deviceId)! >= cfg.riskWindowsForWorkOrder) {
        const wo: WorkOrder = { workOrderId: `WO-${randomUUID().slice(0, 8).toUpperCase()}`, deviceId: p.deviceId, storeId: p.storeId, openedAt: p.ts, risk: p.risk, status: "OPEN" };
        open.set(p.deviceId, wo);
        await bus.publish(TOPICS.workOrders.name, { key: p.deviceId, value: wo });
        log.info("work order opened", { deviceId: p.deviceId, workOrderId: wo.workOrderId, risk: p.risk });
      } else if (existing && lowStreak.get(p.deviceId)! >= cfg.riskWindowsForWorkOrder) {
        open.delete(p.deviceId);
        await bus.publish(TOPICS.workOrders.name, { key: p.deviceId, value: { ...existing, status: "CLOSED" } });
      }
    };

    let running = false;
    const timer = setInterval(async () => {
      if (running) return; // never overlap cycles: if scoring is slower than the interval, skip a tick
      running = true;
      const stop = scoreSecs.startTimer();
      try {
        const now = Date.now();
        const preds: Prediction[] = (await scoreAll()).map(s => ({ ...s, ts: now, modelVersion: MODEL_VERSION }));
        if (preds.length) await bus.publish(TOPICS.predictions.name, preds.map(p => ({ key: p.deviceId, value: p })));
        for (const p of preds) await workOrders(p);
      } catch (err) { log.error("scoring cycle failed", { err }); }
      finally { stop(); running = false; }
    }, cfg.predictionEveryMs);
    rt.lifecycle.onShutdown("predictor-timer", () => clearInterval(timer));
    await rt.serveOps("predictor");
  },
};
