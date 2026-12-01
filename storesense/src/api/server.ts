import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import type { Bus } from "../bus/Bus.js";
import { CommandRequest } from "../domain/types.js";
import type { EdgeSimulator } from "../edge/simulator.js";
import { CommandError, type CommandService } from "../pipeline/commandService.js";
import type { Normaliser } from "../pipeline/normaliser.js";
import type { ReadModel } from "./readModel.js";

const PUBLIC = fileURLToPath(new URL("../../public/", import.meta.url));
const MIME: Record<string, string> = { ".html": "text/html; charset=utf-8", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml" };

const Chaos = z.discriminatedUnion("action", [
  z.object({ action: z.enum(["wan-down", "wan-up"]), storeId: z.string() }),
  z.object({ action: z.enum(["degrade", "fail", "kill", "heal", "garbage"]), deviceId: z.string() }),
]);

interface Deps { bus: Bus; model: ReadModel; edge: EdgeSimulator; commands: CommandService; normaliser: Normaliser }

/** Pipeline metrics sampled once a second: per-topic rate (6 s sliding window = 3 device ticks) + consumer lag. */
class Metrics {
  private samples: Array<{ ts: number; counts: Map<string, number> }> = [];
  topics: Array<{ topic: string; partitions: number; messages: number; ratePerSec: number }> = [];
  groups: Array<{ groupId: string; topic: string; lag: number }> = [];
  throughput: number[] = []; // telemetry.clean msgs/s, last 60 s
  constructor(private bus: Bus) {}
  async sample() {
    const s = await this.bus.stats();
    const now = Date.now();
    this.samples.push({ ts: now, counts: new Map(s.topics.map(t => [t.topic, t.messages])) });
    while (this.samples.length > 7) this.samples.shift();
    const first = this.samples[0]!;
    const secs = Math.max(1, (now - first.ts) / 1000);
    this.topics = s.topics.map(t => ({ ...t, ratePerSec: Math.round((t.messages - (first.counts.get(t.topic) ?? t.messages)) / secs) }));
    this.groups = s.groups;
    this.throughput.push(this.topics.find(t => t.topic === "telemetry.clean")?.ratePerSec ?? 0);
    if (this.throughput.length > 60) this.throughput.shift();
  }
}

export function startServer(port: number, d: Deps) {
  const metrics = new Metrics(d.bus);
  const clients = new Set<ServerResponse>();

  const snapshot = () => {
    const devices = d.model.devices();
    return {
      ts: Date.now(),
      bus: d.bus.kind,
      kpis: {
        devices: devices.length,
        online: devices.filter(x => x.status === "OK" || x.status === "BREACH").length,
        activeAlerts: d.model.activeAlerts.size,
        breaches: devices.filter(x => x.status === "BREACH").length,
        atRisk: devices.filter(x => (x.risk ?? 0) >= 0.7).length,
        openWorkOrders: [...d.model.workOrders.values()].filter(w => w.status === "OPEN").length,
        dlq: d.model.dlqCount,
        duplicatesDropped: d.normaliser.duplicates,
        readingsPerSec: metrics.throughput.at(-1) ?? 0,
        maxLag: Math.max(0, ...metrics.groups.map(g => g.lag)),
      },
      throughput: metrics.throughput,
      stores: d.model.stores(),
      edge: d.edge.edgeStatus(),
      faults: d.edge.faults(),
      devices,
      alerts: d.model.alerts.slice(0, 40),
      dlq: d.model.dlq.slice(0, 10),
      topics: metrics.topics,
      groups: metrics.groups,
    };
  };

  const tick = setInterval(async () => {
    try { await metrics.sample(); } catch (e) { console.error("[metrics]", e); }
    if (!clients.size) return;
    const frame = `event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`;
    for (const c of clients) c.write(frame);
  }, 1_000);

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", "http://x");
      const path = url.pathname;

      if (req.method === "GET" && path === "/api/health") return json(res, 200, { ok: true, bus: d.bus.kind });
      if (req.method === "GET" && path === "/api/snapshot") return json(res, 200, snapshot());
      if (req.method === "GET" && path === "/api/stream") {
        res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
        res.write(`event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`);
        clients.add(res);
        req.on("close", () => clients.delete(res));
        return;
      }
      const dm = /^\/api\/devices\/([\w-]+)$/.exec(path);
      if (req.method === "GET" && dm) {
        const dev = d.model.device(dm[1]!);
        return dev ? json(res, 200, dev) : json(res, 404, { error: "not found" });
      }
      if (req.method === "POST" && path === "/api/commands") {
        const parsed = CommandRequest.safeParse(await body(req));
        if (!parsed.success) return json(res, 400, { error: parsed.error.issues });
        try { return json(res, 202, await d.commands.issue(parsed.data)); }
        catch (e) { if (e instanceof CommandError) return json(res, 400, { error: e.message }); throw e; }
      }
      if (req.method === "POST" && path === "/api/chaos") {
        const parsed = Chaos.safeParse(await body(req));
        if (!parsed.success) return json(res, 400, { error: parsed.error.issues });
        const c = parsed.data;
        const ok = "storeId" in c
          ? d.edge.setWan(c.storeId, c.action === "wan-up")
          : c.action === "garbage" ? d.edge.injectGarbage(c.deviceId)
          : d.edge.setFault(c.deviceId, ({ degrade: "DEGRADING", fail: "FAILED", kill: "DEAD", heal: "NONE" } as const)[c.action]);
        return json(res, ok ? 200 : 404, { ok });
      }
      if (req.method === "GET" && !path.startsWith("/api/")) return serveStatic(res, path);
      json(res, 404, { error: "not found" });
    } catch (e) {
      console.error("[http]", e);
      if (!res.headersSent) json(res, 500, { error: "internal error" });
    }
  });

  server.listen(port, () => console.log(`StoreSense dashboard on http://localhost:${port}  (bus: ${d.bus.kind})`));
  return { close: () => { clearInterval(tick); for (const c of clients) c.end(); server.close(); } };
}

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(data));
}

async function body(req: IncomingMessage): Promise<unknown> {
  let raw = "";
  for await (const chunk of req) { raw += chunk; if (raw.length > 64_000) throw new Error("body too large"); }
  try { return JSON.parse(raw || "{}"); } catch { return null; }
}

async function serveStatic(res: ServerResponse, path: string) {
  const rel = normalize(path === "/" ? "index.html" : path.slice(1));
  if (rel.startsWith("..")) return json(res, 400, { error: "bad path" });
  try {
    const data = await readFile(join(PUBLIC, rel));
    res.writeHead(200, { "content-type": MIME[extname(rel)] ?? "application/octet-stream" });
    res.end(data);
  } catch { json(res, 404, { error: "not found" }); }
}
