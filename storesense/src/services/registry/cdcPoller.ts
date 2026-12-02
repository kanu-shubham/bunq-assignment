import { TOPICS } from "../../domain/topics.js";
import type { Runtime, ServiceModule } from "../../runtime.js";
import type { VersionedDevice } from "../../data/index.js";

/**
 * "Simulated CDC": polls the devices table and publishes changes to the
 * compacted device.registry topic. Used when Debezium isn't running
 * (CDC=simulated, the default). Production uses Debezium (CDC=debezium).
 *
 * It exists partly to show WHY log-based CDC wins. Polling on updated_at:
 *  - can't see deletes (a deleted row can't be selected);
 *  - can MISS rows: a transaction that started earlier but commits after our
 *    poll has an updated_at older than our high-water mark. We mitigate with a
 *    look-back window and per-device version tracking, but it's a mitigation;
 *  - costs a query per interval even when nothing changed, and adds up to one
 *    interval of latency.
 */
const LOOKBACK_MS = 5_000;

export const cdcPollerService: ServiceModule = {
  name: "cdc-poller",
  async start(rt: Runtime) {
    if (rt.cfg.CDC === "debezium") { rt.log.info("CDC=debezium: Debezium owns device.registry; poller not started"); return; }
    const [bus, repos] = await Promise.all([rt.bus(), rt.repos()]);
    const log = rt.log.child({ component: "cdc-poller" });
    const published = rt.metrics.counter("cdc_poller_published_total", "Registry changes published by the polling CDC");
    const versions = new Map<string, number>();
    let highWater = 0;
    let stopped = false;

    const toRecord = (d: VersionedDevice) => ({ deviceId: d.deviceId, storeId: d.storeId, kind: d.kind, model: d.model, firmware: d.firmware, maxTempC: d.maxTempC, version: d.version });

    const poll = async () => {
      const changed = await repos.devices.changedSince(highWater - LOOKBACK_MS);
      const fresh = changed.filter(d => versions.get(d.deviceId) !== d.version);
      if (fresh.length) {
        await bus.publish(TOPICS.registry.name, fresh.map(d => ({ key: d.deviceId, value: toRecord(d) })));
        fresh.forEach(d => versions.set(d.deviceId, d.version));
        published.inc({}, fresh.length);
        log.info("registry changes published", { count: fresh.length });
      }
      for (const d of changed) highWater = Math.max(highWater, d.updatedAt);
    };

    const loop = async () => {
      while (!stopped) {
        try { await poll(); } catch (err) { log.error("cdc poll failed", { err }); }
        await new Promise(r => setTimeout(r, 500));
      }
    };
    void loop();
    rt.lifecycle.onShutdown("cdc-poller", () => { stopped = true; });
    await rt.serveOps("cdc-poller");
  },
};
