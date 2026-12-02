import { z } from "zod";
import { Router, sendJson } from "../../platform/http.js";
import type { Runtime, ServiceModule } from "../../runtime.js";
import { EdgeSimulator } from "./simulator.js";

const Chaos = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["wan-down", "wan-up"]), storeId: z.string() }),
  z.object({ action: z.enum(["degrade", "fail", "kill", "heal", "garbage"]), deviceId: z.string() }),
]);

/** The store edge (devices, gateways, MQTT bridge), plus a small HTTP API for fault injection. */
export const edgeService: ServiceModule = {
  name: "edge",
  async start(rt: Runtime) {
    const bus = await rt.bus();
    const c = rt.cfg;
    const edge = new EdgeSimulator(bus, {
      stores: c.STORES, devicesPerStore: c.DEVICES_PER_STORE, readingIntervalMs: c.READING_INTERVAL_MS,
      duplicateRate: c.duplicateRate, garbageRate: c.garbageRate,
    }, rt.metrics);
    rt.metrics.gauge("edge_outbox_queued", "Readings buffered in store gateways (WAN down)", g => {
      for (const s of edge.edgeStatus()) g.set(s.queued, { store: s.storeId });
    });

    const router = new Router()
      .get("/edge/status", (_req, res) => sendJson(res, 200, { stores: edge.edgeStatus(), faults: edge.faults() }))
      .post("/api/chaos", async (req, res) => {
        const a = await req.body(Chaos);
        const ok = "storeId" in a
          ? edge.setWan(a.storeId, a.action === "wan-up")
          : a.action === "garbage" ? edge.injectGarbage(a.deviceId)
          : edge.setFault(a.deviceId, ({ degrade: "DEGRADING", fail: "FAILED", kill: "DEAD", heal: "NONE" } as const)[a.action]);
        rt.log.info("chaos", { ...a, ok });
        sendJson(res, ok ? 200 : 404, { ok });
      });
    await rt.serveHttp("edge", c.EDGE_PORT, router);
    if (c.SIMULATE_EDGE) await edge.start();
    rt.lifecycle.onShutdown("edge", () => edge.stop()); // stop ticking, flush the bridge's last batch
  },
};
