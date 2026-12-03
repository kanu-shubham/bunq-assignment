import { once } from "node:events";
import type { ServerResponse } from "node:http";
import { z } from "zod";
import { TtlLruCache } from "../../platform/cache.js";
import { HttpError, Router, sendJson } from "../../platform/http.js";
import { CircuitBreaker } from "../../platform/resilience/circuitBreaker.js";
import { withTimeout } from "../../platform/resilience/timeout.js";
import type { Runtime, ServiceModule } from "../../runtime.js";
import type { Bus } from "../../platform/bus/Bus.js";
import { ReadModel } from "./readModel.js";

const RANGES: Record<string, number> = { "15m": 15 * 60_000, "1h": 3_600_000, "6h": 6 * 3_600_000, "24h": 86_400_000, "7d": 7 * 86_400_000 };
const RangeQ = z.enum(["15m", "1h", "6h", "24h", "7d"]).default("15m");

/**
 * The read side (CQRS). Two sources:
 *  - an in-memory read model built from topics (current state, alerts, predictions)
 *  - Postgres for history (raw rows, rollups, exports)
 * Endpoints are shaped for the screen, cached where it's safe, and the live
 * overview is pushed over Server-Sent Events once a second.
 */
export const queryApiService: ServiceModule = {
  name: "query-api",
  async start(rt: Runtime) {
    const [bus, repos] = await Promise.all([rt.bus(), rt.repos()]);
    const log = rt.log.child({ component: "query-api" });
    const model = new ReadModel(bus, rt.viewGroup, log);
    rt.lifecycle.addReadinessCheck("read-model", () => model.loaded);
    await model.start();

    const metrics = new PipelineMetrics(bus);
    const statsCache = new TtlLruCache<unknown>(1_000, 10_000);
    const edgeBreaker = new CircuitBreaker("edge", { minCalls: 3, windowSize: 6, openMs: 10_000 });
    let edgeStatus: { stores: Array<{ storeId: string; wanUp: boolean; queued: number }>; faults: Record<string, string> } = { stores: [], faults: {} };

    // Edge status is "nice to have" on the dashboard: short timeout, breaker, and
    // the last good value on failure. A dead edge service must not slow this API down.
    const refreshEdge = async () => {
      try {
        edgeStatus = await edgeBreaker.exec(() => withTimeout(async signal => {
          const r = await fetch(`${rt.cfg.EDGE_URL}/edge/status`, { signal });
          if (!r.ok) throw new Error(`edge status ${r.status}`);
          return r.json() as Promise<typeof edgeStatus>;
        }, 500));
      } catch { /* keep the last good value */ }
    };

    const snapshot = () => {
      const devices = model.devices();
      return {
        ts: Date.now(),
        bus: bus.kind,
        storage: repos.kind,
        kpis: {
          devices: devices.length,
          online: devices.filter(x => x.status === "OK" || x.status === "BREACH").length,
          activeAlerts: model.activeAlertCount(),
          breaches: devices.filter(x => x.status === "BREACH").length,
          atRisk: devices.filter(x => (x.risk ?? 0) >= 0.7).length,
          openWorkOrders: [...model.workOrders.values()].filter(w => w.status === "OPEN" && model.profiles.has(w.deviceId)).length,
          dlq: model.dlqCount,
          readingsPerSec: metrics.throughput.at(-1) ?? 0,
          maxLag: Math.max(0, ...metrics.groups.map(g => g.lag)),
        },
        throughput: metrics.throughput,
        stores: model.stores(),
        edge: edgeStatus.stores,
        faults: edgeStatus.faults,
        devices,
        alerts: model.alerts.filter(a => model.profiles.has(a.deviceId)).slice(0, 40),
        dlq: model.dlq.slice(0, 10),
        topics: metrics.topics,
        groups: metrics.groups,
      };
    };

    // SSE fan-out: ONE snapshot is serialised per tick and written to every client,
    // instead of building it once per client. Slow clients are dropped rather than
    // allowed to buffer unbounded data in this process (backpressure).
    const clients = new Set<ServerResponse>();
    rt.metrics.gauge("sse_clients", "Connected dashboard streams", g => g.set(clients.size));
    // setInterval doesn't wait for an async callback. If sampling (about 20 Kafka admin calls)
    // takes longer than a second, ticks would overlap and pile more load onto a slow Kafka,
    // exactly during the incident you need the dashboard for. So skip a tick while one runs.
    let sampling = false;
    const tick = setInterval(async () => {
      if (!sampling) {
        sampling = true;
        try { await Promise.all([metrics.sample(), refreshEdge()]); } catch (err) { log.warn("metrics sample failed", { err }); }
        finally { sampling = false; }
      }
      if (!clients.size) return;
      const frame = `event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`;
      for (const c of clients) {
        if (c.writableLength > 1_000_000) { log.warn("dropping slow SSE client"); c.destroy(); clients.delete(c); continue; }
        c.write(frame);
      }
    }, 1_000);
    rt.lifecycle.onShutdown("sse", () => { clearInterval(tick); for (const c of clients) c.end(); });

    // Accepts epoch milliseconds or an ISO date. A typo must be a 400: NaN would reach Postgres as
    // "Invalid Date" and turn a client mistake into a 500.
    const parseTime = (v: string | null, fallback: number) => {
      if (!v) return fallback;
      const t = Number.isFinite(Number(v)) ? Number(v) : Date.parse(v);
      if (!Number.isFinite(t)) throw new HttpError(400, "bad_time", `not a timestamp: ${v.slice(0, 40)}`);
      return t;
    };

    const router = new Router()
      .get("/api/snapshot", (_req, res) => sendJson(res, 200, snapshot()))
      .get("/api/stream", (req, res) => {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
        res.write(`retry: 2000\nevent: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`);
        clients.add(res);
        req.raw.on("close", () => clients.delete(res));
      })
      .get("/api/devices/:id", (req, res) => {
        const d = model.device(req.params.id!);
        if (!d) throw new HttpError(404, "not_found", "no such device");
        sendJson(res, 200, d);
      })
      // Raw rows, keyset-paginated: ?from&to&limit&cursor
      .get("/api/devices/:id/history", async (req, res) => {
        const now = Date.now();
        const limit = Math.min(5_000, Math.max(1, Number(req.query.get("limit") ?? 500)));
        const page = await repos.telemetry.history(req.params.id!, {
          from: parseTime(req.query.get("from"), now - 3_600_000), to: parseTime(req.query.get("to"), now + 60_000),
          limit, cursor: req.query.get("cursor") ?? undefined,
        });
        sendJson(res, 200, page);
      })
      // Chart series: picks raw rows or rollups depending on the range, so a 7-day chart
      // costs ~300 points either way instead of 300,000 raw rows.
      .get("/api/devices/:id/series", async (req, res) => {
        const range = RangeQ.parse(req.query.get("range") ?? undefined);
        const to = Date.now(), from = to - RANGES[range]!;
        if (RANGES[range]! <= 3_600_000) {
          const page = await repos.telemetry.history(req.params.id!, { from, to: to + 60_000, limit: 2_000 });
          return sendJson(res, 200, { resolution: "raw", points: page.points.reverse() });
        }
        const bucketMinutes = Math.max(1, Math.round(RANGES[range]! / 60_000 / 300));
        const points = await repos.telemetry.rollups(req.params.id!, { from, to, bucketMinutes });
        sendJson(res, 200, { resolution: `${bucketMinutes}m`, points: points.map(p => ({ ts: p.ts, tempC: p.avgTempC, minTempC: p.minTempC, maxTempC: p.maxTempC, powerW: p.avgPowerW })) });
      })
      // Streaming CSV export: constant memory for any size, honours socket backpressure.
      .get("/api/devices/:id/export.csv", async (req, res) => {
        const now = Date.now();
        const from = parseTime(req.query.get("from"), now - 86_400_000), to = parseTime(req.query.get("to"), now + 60_000);
        res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${req.params.id}.csv"` });
        res.write("ts,event_id,temp_c,power_w\n");
        let rows = 0;
        for await (const chunk of repos.telemetry.exportRows(req.params.id!, { from, to, chunk: 2_000 })) {
          if (req.signal.aborted) break; // client went away: stop reading from the DB
          const text = chunk.map(r => `${new Date(r.ts).toISOString()},${r.eventId},${r.tempC ?? ""},${r.powerW ?? ""}`).join("\n") + "\n";
          rows += chunk.length;
          if (!res.write(text)) await Promise.race([once(res, "drain"), once(res, "close")]); // wait for the client to catch up
        }
        res.end();
        log.info("export finished", { deviceId: req.params.id, rows });
      })
      // Aggregates over rollups, cached with stampede protection (many dashboards, one query).
      .get("/api/stores/:id/stats", async (req, res) => {
        const range = z.enum(["1h", "6h", "24h", "7d"]).default("1h").parse(req.query.get("range") ?? undefined);
        const key = `${req.params.id}|${range}`;
        const hit = statsCache.get(key) !== undefined;
        const to = Date.now();
        const data = await statsCache.getOrLoad(key, () => repos.telemetry.storeStats(req.params.id!, { from: to - RANGES[range]!, to }));
        sendJson(res, 200, { storeId: req.params.id, range, devices: data }, { "cache-control": "max-age=10", "x-cache": hit ? "HIT" : "MISS" });
      });

    await rt.serveHttp("query-api", rt.cfg.QUERY_API_PORT, router);
  },
};

/** Pipeline metrics sampled once a second: per-topic rate (6 s window) and consumer lag. */
class PipelineMetrics {
  private samples: Array<{ ts: number; counts: Map<string, number> }> = [];
  topics: Array<{ topic: string; partitions: number; messages: number; ratePerSec: number }> = [];
  groups: Array<{ groupId: string; topic: string; lag: number }> = [];
  throughput: number[] = [];
  constructor(private bus: Bus) {}
  async sample() {
    const s = await this.bus.stats();
    const now = Date.now();
    this.samples.push({ ts: now, counts: new Map(s.topics.map(t => [t.topic, t.messages])) });
    while (this.samples.length > 7) this.samples.shift();
    const first = this.samples[0]!;
    const secs = Math.max(1, (now - first.ts) / 1000);
    this.topics = s.topics.map(t => ({ ...t, ratePerSec: Math.round((t.messages - (first.counts.get(t.topic) ?? t.messages)) / secs) }));
    this.groups = s.groups.filter(g => !g.groupId.startsWith("view.")); // durable pipeline groups only
    this.throughput.push(this.topics.find(t => t.topic === "telemetry.clean")?.ratePerSec ?? 0);
    if (this.throughput.length > 60) this.throughput.shift();
  }
}
