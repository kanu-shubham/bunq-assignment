import type { Bus, Subscription } from "../../platform/bus/Bus.js";
import { waitForCatchUp } from "../../platform/bus/Bus.js";
import type { Runtime, ServiceModule } from "../../runtime.js";
import { TOPICS } from "../../domain/topics.js";
import type { CleanReading, DeviceState } from "../../domain/types.js";
import { RegistryView } from "../registry/registryView.js";
import { HealthLogic, type Emit } from "./healthLogic.js";

/**
 * telemetry.clean (+ device.registry) -> device.alerts, device.state.
 *
 * Startup order matters, and is the whole point of this file:
 *  1. load the registry (thresholds) completely
 *  2. restore per-device state from device.state (the changelog)
 *  3. only then start consuming telemetry
 *  4. only declare devices OFFLINE while this consumer is caught up: during a
 *     backlog, "no recent reading" means "we're behind", not "device is silent"
 *
 * Scaling caveat (honest): state is per process. With several instances, Kafka
 * splits partitions between them, but the offline punctuator would also scan
 * devices it no longer owns after a rebalance. Kafka Streams solves this with
 * task-owned state stores; here, run one instance or move to Kafka Streams.
 */
export const healthService: ServiceModule = {
  name: "health",
  async start(rt: Runtime) {
    const bus = await rt.bus();
    const log = rt.log.child({ component: "health" });
    const logic = new HealthLogic(rt.cfg);
    const alertsOut = rt.metrics.counter("health_alerts_total", "Alerts emitted by type");
    const unknown = rt.metrics.counter("health_unknown_device_readings_total", "Readings from devices not in the registry (ignored)");

    const registry = new RegistryView(bus, rt.viewGroup("health-registry"), log);
    rt.lifecycle.addReadinessCheck("registry", () => registry.loaded);
    await registry.start();

    const restored = await restoreState(bus, logic, rt.viewGroup("health-restore"), rt);
    log.info("health state restored", { devices: restored });

    const emit = async (e: Emit) => {
      if (e.alerts.length) {
        e.alerts.forEach(a => alertsOut.inc({ type: a.type }));
        await bus.publish(TOPICS.alerts.name, e.alerts.map(a => ({ key: a.deviceId, value: a, timestamp: a.ts })));
      }
      if (e.state) await bus.publish(TOPICS.state.name, { key: e.state.deviceId, value: e.state });
    };

    const sub = await bus.subscribe<CleanReading>(TOPICS.telemetryClean.name, "health", async m => {
      if (!m.value) return;
      const profile = registry.get(m.key);
      // The registry is fully loaded before we consume (see step 1), so "not found" really
      // means "not a registered device": don't create state or alerts for it.
      if (!profile) { unknown.inc(); return; }
      await emit(logic.onReading(m.value, profile, Date.now()));
    });

    // The punctuator: silence has no event, so check on a wall-clock timer.
    const timer = setInterval(async () => {
      try {
        const lag = await lagOf(bus, sub);
        if (lag > 1_000) { log.debug("skipping offline check while catching up", { lag }); return; }
        for (const e of logic.checkSilent(Date.now(), id => registry.get(id))) await emit(e);
      } catch (err) { log.error("offline check failed", { err }); }
    }, rt.cfg.offlineCheckEveryMs);
    rt.lifecycle.onShutdown("health-punctuator", () => clearInterval(timer));
    await rt.serveOps("health");
  },
};

async function restoreState(bus: Bus, logic: HealthLogic, groupId: string, rt: Runtime) {
  let n = 0;
  const sub = await bus.subscribe<DeviceState>(TOPICS.state.name, groupId, m => {
    if (m.value && !logic.store.has(m.key)) { logic.restore(m.value, Date.now()); n++; }
  }, { fromBeginning: true });
  await waitForCatchUp(bus, TOPICS.state.name, sub, { timeoutMs: 30_000, log: rt.log });
  return n;
}

async function lagOf(bus: Bus, sub: Subscription) {
  const end = await bus.endOffsets(TOPICS.telemetryClean.name);
  const pos = sub.positions();
  let lag = 0;
  for (const [p, e] of end) if (pos.has(p)) lag += Math.max(0, e - pos.get(p)!);
  return lag;
}
