import { hostname } from "node:os";
import { createRepos, type Repos } from "./data/index.js";
import { createBus, type Bus } from "./platform/bus/index.js";
import { loadConfig, type AppConfig } from "./platform/config.js";
import { Router, startHttpServer } from "./platform/http.js";
import { Lifecycle } from "./platform/lifecycle.js";
import { createLogger, type Logger } from "./platform/log.js";
import { Registry, registerProcessMetrics } from "./platform/metrics.js";

/**
 * Everything a service needs, created once per process. A process can host
 * ONE service (production: one container per service, scaled independently)
 * or ALL of them (local dev). The services can't tell the difference: they
 * only talk through the bus, the database and HTTP.
 */
export interface Runtime {
  cfg: AppConfig;
  log: Logger;
  metrics: Registry;
  lifecycle: Lifecycle;
  /** Unique per process start. */
  instanceId: string;
  /**
   * Consumer group for an in-memory VIEW (registry copy, read model, state restore).
   * Unique per process start, so the view always replays the topic from the
   * beginning. Prefixed "view." so dashboards can hide them; Kafka expires their
   * committed offsets after offsets.retention.minutes (7 days by default).
   */
  viewGroup(name: string): string;
  bus(): Promise<Bus>;
  repos(): Promise<Repos>;
  serveHttp(service: string, port: number, router: Router): Promise<void>;
  /** Background services expose /healthz, /readyz, /metrics on one ops port per process. */
  serveOps(service: string): Promise<void>;
}

export interface ServiceModule {
  name: string;
  /** Needs a database shared with other processes (in-memory repos only work in one process). */
  start(rt: Runtime): Promise<void>;
}

export function createRuntime(processName: string): Runtime {
  const cfg = loadConfig();
  const log = createLogger({ service: processName });
  const metrics = new Registry();
  registerProcessMetrics(metrics);
  const lifecycle = new Lifecycle(log, { drainDelayMs: process.env.NODE_ENV === "production" ? 5_000 : 0 });
  let bus: Promise<Bus> | null = null;
  let repos: Promise<Repos> | null = null;
  let httpServers = 0;
  const instanceId = `${hostname()}-${process.pid}-${Date.now().toString(36)}`;

  return {
    cfg, log, metrics, lifecycle,
    instanceId,
    viewGroup: name => `view.${name}.${instanceId}`,
    bus() {
      bus ??= (async () => {
        const b = createBus(cfg.BUS, cfg.kafkaBrokers, log.child({ component: "bus" }), `storesense-${processName}`);
        await b.start();
        lifecycle.onShutdown("bus", () => b.stop()); // registered early -> runs late (after consumers' owners stop)
        return b;
      })();
      return bus;
    },
    repos() {
      repos ??= (async () => {
        const r = await createRepos(cfg, `storesense-${processName}`, log.child({ component: "db" }), metrics);
        lifecycle.onShutdown("repos", () => r.close());
        log.info("repositories ready", { kind: r.kind });
        return r;
      })();
      return repos;
    },
    async serveHttp(service, port, router) {
      httpServers++;
      await startHttpServer({ service, port, router, log: log.child({ http: service }), metrics, lifecycle });
    },
    async serveOps(service) {
      if (httpServers > 0) return; // some HTTP server in this process already exposes /metrics
      httpServers++;
      await startHttpServer({ service, port: cfg.METRICS_PORT_BASE, router: new Router(), log: log.child({ http: "ops" }), metrics, lifecycle });
    },
  };
}
