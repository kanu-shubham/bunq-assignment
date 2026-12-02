import client from 'prom-client';

/**
 * Prometheus metrics. Latency is a HISTOGRAM, not an average: averages hide the
 * slow tail, and p99 is what your slowest users (and fan-out callers) feel.
 */
export const registry = new client.Registry();
client.collectDefaultMetrics({ register: registry }); // includes event-loop lag, heap, GC

export const httpDuration = new client.Histogram({
  name: 'http_server_duration_seconds',
  help: 'HTTP request duration',
  labelNames: ['method', 'route', 'status'] as const,
  buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

export const downstreamDuration = new client.Histogram({
  name: 'http_client_duration_seconds',
  help: 'Outgoing HTTP call duration',
  labelNames: ['target', 'outcome'] as const,
  buckets: [0.002, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5],
  registers: [registry],
});

export const eventsProcessed = new client.Counter({
  name: 'events_processed_total',
  help: 'Events handled by consumers',
  labelNames: ['consumer', 'outcome'] as const,
  registers: [registry],
});

export const circuitState = new client.Gauge({
  name: 'circuit_breaker_open',
  help: '1 when the circuit breaker is open',
  labelNames: ['name'] as const,
  registers: [registry],
});
