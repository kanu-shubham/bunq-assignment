import { createRuntime, type ServiceModule } from "./runtime.js";
import { cdcPollerService } from "./services/registry/cdcPoller.js";
import { commandApiService } from "./services/command-api/service.js";
import { edgeService } from "./services/edge/service.js";
import { gatewayService } from "./services/gateway/service.js";
import { healthService } from "./services/health/service.js";
import { normaliserService } from "./services/normaliser/service.js";
import { outboxRelayService } from "./services/outbox-relay/service.js";
import { predictorService } from "./services/predictor/service.js";
import { queryApiService } from "./services/query-api/service.js";
import { telemetryStoreService } from "./services/telemetry-store/service.js";

/**
 * Entry point for every service. SERVICES=all runs the whole system in one
 * process (dev); SERVICES=normaliser runs just that one (one container per
 * service in production). Start order: the source of truth and consumers
 * first, producers (the edge) and the public gateway last.
 */
const ALL: ServiceModule[] = [
  commandApiService,      // seeds the devices table (source of truth)
  cdcPollerService,       // devices table -> device.registry (unless Debezium does it)
  telemetryStoreService,
  normaliserService,
  healthService,          // waits for the registry before consuming
  predictorService,
  outboxRelayService,
  queryApiService,
  edgeService,            // starts producing telemetry
  gatewayService,         // opens the front door last
];

const selected = process.env.SERVICES && process.env.SERVICES !== "all" ? process.env.SERVICES.split(",").map(s => s.trim()) : null;
const services = selected ? ALL.filter(s => selected.includes(s.name)) : ALL;
const unknown = selected?.filter(n => !ALL.some(s => s.name === n)) ?? [];

const rt = createRuntime(selected?.length === 1 ? selected[0]! : "storesense");
rt.lifecycle.installSignalHandlers();

async function main() {
  if (unknown.length) throw new Error(`unknown service(s): ${unknown.join(", ")}. Known: ${ALL.map(s => s.name).join(", ")}`);
  const repos = rt.cfg.DATABASE_URL ? "postgres" : "memory";
  if (selected && repos === "memory" && services.some(s => ["command-api", "telemetry-store", "query-api", "outbox-relay", "cdc-poller"].includes(s.name)) && services.length < ALL.length)
    rt.log.warn("running a subset of services on in-memory repositories: data is NOT shared with other processes; set DATABASE_URL");
  rt.log.info("starting", { services: services.map(s => s.name), bus: rt.cfg.BUS, repos, cdc: rt.cfg.CDC });
  for (const s of services) {
    const t0 = Date.now();
    await s.start(rt);
    rt.log.info("service started", { service: s.name, ms: Date.now() - t0 });
  }
  rt.log.info("all services up", { dashboard: services.some(s => s.name === "gateway") ? `http://localhost:${rt.cfg.GATEWAY_PORT}` : undefined });
}

main().catch(err => { rt.log.error("startup failed", { err }); void rt.lifecycle.shutdown("startup failure", 1); });
