import Fastify, { type FastifyInstance } from 'fastify';
import { randomUUID } from 'node:crypto';
import { AppError } from '../errors.ts';
import { runWithContext } from '../context.ts';
import { logger } from '../logger.ts';
import { httpDuration, registry } from '../metrics.ts';
import { isShuttingDown } from '../shutdown.ts';
import { BulkheadFullError } from '../resilience/bulkhead.ts';
import { CircuitOpenError } from '../resilience/circuitBreaker.ts';
import { TimeoutError } from '../resilience/timeout.ts';
import { HttpError } from './client.ts';

/**
 * Shared HTTP setup for every service:
 *  - request id: reuse the caller's x-request-id or create one, return it, log it everywhere
 *  - deadline: x-request-deadline (epoch ms) from the caller limits how long we may work
 *  - metrics: latency histogram per route, plus /metrics for Prometheus
 *  - health: /health/live (process is up) and /health/ready (can serve traffic)
 *  - errors: one JSON shape { error: { code, message } } with the right status
 */
export function buildServer(opts: { readiness?: () => Promise<void>; defaultBudgetMs?: number } = {}): FastifyInstance {
  const app = Fastify({
    logger: false,
    genReqId: (req) => (req.headers['x-request-id'] as string | undefined) ?? randomUUID(),
    bodyLimit: 64 * 1024,
    connectionTimeout: 10_000,
    keepAliveTimeout: 65_000, // longer than a typical load balancer's idle timeout
  });

  // Run the rest of each request inside its context, so every log line and
  // outgoing call sees the request id and deadline.
  app.addHook('onRequest', (req, reply, done) => {
    reply.header('x-request-id', req.id);
    const deadlineHeader = req.headers['x-request-deadline'];
    // Edge services (the gateway) start the clock; inner services inherit the caller's deadline.
    const deadline = deadlineHeader ? Number(deadlineHeader)
      : opts.defaultBudgetMs ? Date.now() + opts.defaultBudgetMs : undefined;
    runWithContext({ requestId: req.id, deadline }, done);
  });

  app.addHook('onResponse', (req, reply, done) => {
    const route = req.routeOptions.url ?? 'unmatched';
    httpDuration.observe({ method: req.method, route, status: String(reply.statusCode) }, reply.elapsedTime / 1000);
    if (reply.statusCode >= 500) logger.warn({ method: req.method, route, status: reply.statusCode, ms: reply.elapsedTime }, 'request failed');
    done();
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof AppError) {
      return reply.status(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    }
    const fastifyErr = err as { validation?: unknown; statusCode?: number; message: string };
    if (fastifyErr.validation) {
      return reply.status(400).send({ error: { code: 'VALIDATION', message: fastifyErr.message } });
    }
    if (err instanceof BulkheadFullError || err instanceof CircuitOpenError) {
      return reply.status(503).header('retry-after', '1').send({ error: { code: 'UNAVAILABLE', message: err.message } });
    }
    if (err instanceof HttpError) {
      // A dependency kept failing after retries. Pass on "unavailable / slow down",
      // otherwise 502 Bad Gateway: the problem is upstream, not in this service.
      const status = err.status === 503 || err.status === 429 ? err.status : 502;
      return reply.status(status).send({ error: { code: 'UPSTREAM_ERROR', message: `Upstream responded ${err.status}` } });
    }
    if (err instanceof TimeoutError) {
      return reply.status(504).send({ error: { code: 'TIMEOUT', message: err.message } });
    }
    if (fastifyErr.statusCode && fastifyErr.statusCode < 500) {
      return reply.status(fastifyErr.statusCode).send({ error: { code: 'BAD_REQUEST', message: fastifyErr.message } });
    }
    logger.error({ err, url: req.url }, 'unhandled error');
    return reply.status(500).send({ error: { code: 'INTERNAL', message: 'Internal error' } });
  });

  app.get('/health/live', async () => ({ status: 'ok' }));
  app.get('/health/ready', async (_req, reply) => {
    // During shutdown report "not ready" so the load balancer stops sending traffic
    // while in-flight requests finish.
    if (isShuttingDown()) return reply.status(503).send({ status: 'shutting_down' });
    try {
      await opts.readiness?.();
      return { status: 'ready' };
    } catch (err) {
      return reply.status(503).send({ status: 'not_ready', reason: (err as Error).message });
    }
  });
  app.get('/metrics', async (_req, reply) => {
    reply.header('content-type', registry.contentType);
    return registry.metrics();
  });

  return app;
}
