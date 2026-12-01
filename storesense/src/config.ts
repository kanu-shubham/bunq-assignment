/**
 * All tunables in one place. Defaults are "demo speed": a reading every 2 s
 * instead of 30 s and a 20 s breach window instead of 10 min, so the whole
 * alert lifecycle is visible within a minute of starting the app.
 */
const num = (name: string, fallback: number): number => {
  const v = process.env[name];
  const n = v === undefined ? NaN : Number(v);
  return Number.isFinite(n) ? n : fallback;
};

export const config = {
  bus: (process.env.BUS ?? "memory") as "memory" | "kafka",
  kafkaBrokers: (process.env.KAFKA_BROKERS ?? "localhost:9092").split(","),
  port: num("PORT", 3000),

  stores: num("STORES", 12),
  devicesPerStore: num("DEVICES_PER_STORE", 8),
  readingIntervalMs: num("READING_INTERVAL_MS", 2_000),

  breachForMs: num("BREACH_FOR_MS", 20_000),       // prod: 10 min
  offlineAfterMs: num("OFFLINE_AFTER_MS", 10_000), // prod: 5 min
  offlineCheckEveryMs: 2_000,
  startupGraceMs: num("STARTUP_GRACE_MS", 8_000),

  predictionEveryMs: 5_000,
  riskWorkOrderThreshold: 0.7,
  riskWindowsForWorkOrder: 3,

  /** Probability a gateway re-sends a reading (simulates crash after publish, before outbox delete). */
  duplicateRate: 0.02,
  /** Probability a device sends a corrupt payload. */
  garbageRate: 0.005,
};

export type Config = typeof config;
