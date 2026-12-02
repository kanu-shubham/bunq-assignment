/**
 * Twelve-factor config: everything comes from environment variables, with
 * defaults that work on a laptop. Read once at startup, then treated as immutable.
 */
function str(name: string, fallback: string): string {
  return process.env[name] ?? fallback;
}

function int(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number.parseInt(raw, 10);
  if (Number.isNaN(value)) throw new Error(`Environment variable ${name} must be an integer, got "${raw}"`);
  return value;
}

export const config = Object.freeze({
  env: str('NODE_ENV', 'development'),
  logLevel: str('LOG_LEVEL', 'info'),
  databaseUrl: str('DATABASE_URL', 'postgres://postgres@localhost:5432/platform'),
  dbPoolSize: int('DB_POOL_SIZE', 20),
  redisUrl: str('REDIS_URL', 'redis://localhost:6379'),
  kafkaBrokers: str('KAFKA_BROKERS', 'localhost:9092').split(','),
  ledgerPort: int('LEDGER_PORT', 3001),
  gatewayPort: int('GATEWAY_PORT', 3000),
  ledgerUrl: str('LEDGER_URL', 'http://localhost:3001'),
  // gateway
  rateLimitCapacity: int('RATE_LIMIT_CAPACITY', 100),     // burst size per client
  rateLimitRefillPerSec: int('RATE_LIMIT_REFILL_PER_SEC', 50),
  maxInFlight: int('MAX_IN_FLIGHT', 1000),                 // load shedding above this
  requestBudgetMs: int('REQUEST_BUDGET_MS', 2000),         // total time a request may take
  // risk
  velocityWindowSec: int('VELOCITY_WINDOW_SEC', 60),
  velocityMaxTransfers: int('VELOCITY_MAX_TRANSFERS', 5),
});

export const topics = Object.freeze({
  transfers: 'ledger.transfers',
  transfersDlq: 'ledger.transfers.dlq',
  riskAlerts: 'risk.alerts',
});
