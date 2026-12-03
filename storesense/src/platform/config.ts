import { z } from "zod";

/**
 * Configuration comes from the environment (12-factor), is validated at
 * startup, and the process refuses to start if it's wrong: failing at boot is
 * far cheaper than failing at 3 AM on the first request that needs a missing value.
 */
const bool = z.enum(["true", "false", "1", "0"]).transform(v => v === "true" || v === "1");
const int = (d: number) => z.coerce.number().int().default(d);

const Env = z.object({
  SERVICES: z.string().default("all"),        // comma list, or "all" to run everything in one process
  BUS: z.enum(["memory", "kafka"]).default("memory"),
  KAFKA_BROKERS: z.string().default("localhost:9092"),
  DATABASE_URL: z.string().optional(),       // absent -> in-memory repositories
  CDC: z.enum(["simulated", "debezium"]).default("simulated"),

  GATEWAY_PORT: int(3000),
  QUERY_API_PORT: int(3001),
  COMMAND_API_PORT: int(3002),
  EDGE_PORT: int(3003),
  METRICS_PORT_BASE: int(3010),              // background services expose /metrics from here up
  QUERY_API_URL: z.string().default("http://localhost:3001"),
  COMMAND_API_URL: z.string().default("http://localhost:3002"),
  EDGE_URL: z.string().default("http://localhost:3003"),

  STORES: int(12),
  DEVICES_PER_STORE: int(8),
  READING_INTERVAL_MS: int(2_000),
  BREACH_FOR_MS: int(20_000),
  OFFLINE_AFTER_MS: int(10_000),
  PREDICTION_EVERY_MS: int(5_000),
  PREDICTOR_WORKERS: int(2),

  TELEMETRY_RETENTION_DAYS: int(7),
  SINK_BATCH_SIZE: int(1_000),

  RATE_LIMIT_PER_SEC: int(50),
  RATE_LIMIT_BURST: int(100),
  UPSTREAM_TIMEOUT_MS: int(3_000),
  TRUST_PROXY: bool.default("false"),        // true only behind a load balancer that sets X-Forwarded-For
  SIMULATE_EDGE: bool.default("true"),
});

export type AppConfig = ReturnType<typeof loadConfig>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env) {
  const parsed = Env.safeParse(env);
  if (!parsed.success) {
    const problems = parsed.error.issues.map(i => `  ${i.path.join(".")}: ${i.message}`).join("\n");
    throw new Error(`invalid configuration:\n${problems}`);
  }
  const e = parsed.data;
  return {
    ...e,
    kafkaBrokers: e.KAFKA_BROKERS.split(","),
    services: e.SERVICES === "all" ? null : new Set(e.SERVICES.split(",").map(s => s.trim())),
    // Pipeline tuning (production values in comments)
    breachForMs: e.BREACH_FOR_MS,          // prod: 10 min
    offlineAfterMs: e.OFFLINE_AFTER_MS,    // prod: 5 min
    offlineCheckEveryMs: 2_000,
    predictionEveryMs: e.PREDICTION_EVERY_MS,
    riskWorkOrderThreshold: 0.7,
    riskWindowsForWorkOrder: 3,
    duplicateRate: 0.02,
    garbageRate: 0.005,
  };
}
