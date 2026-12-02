import type { FastifyInstance, FastifyReply } from 'fastify';
import type { CacheAside } from '../../lib/cache.ts';
import { badRequest } from '../../lib/errors.ts';
import type { ServiceClient } from '../../lib/http/client.ts';
import type { RateLimiter } from '../../lib/rateLimit.ts';

/**
 * The public API. The gateway owns cross-cutting concerns so the services behind it
 * don't have to: rate limiting, load shedding, time budgets, response caching, and
 * composing several backend calls into one response.
 */
export type GatewayDeps = {
  ledger: ServiceClient;
  rateLimiter: RateLimiter;
  cache: CacheAside;
  maxInFlight: number;
};

function forward(reply: FastifyReply, res: { status: number; body: unknown; headers: Headers }) {
  const replayed = res.headers.get('idempotent-replayed');
  if (replayed) reply.header('idempotent-replayed', replayed);
  return reply.status(res.status).send(res.body);
}

export function registerGatewayRoutes(app: FastifyInstance, deps: GatewayDeps): void {
  let inFlight = 0;

  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/v1/')) return; // health and metrics are never limited

    // 1. Load shedding: above maxInFlight concurrent requests, reject immediately.
    //    Check AND reserve the slot in the same synchronous step. Checking here but
    //    incrementing after the `await` below is a race: every request arriving during
    //    that await would see the old count and get in. (Found by the load-shedding test.)
    if (inFlight >= deps.maxInFlight) {
      return reply.status(503).header('retry-after', '1').send({ error: { code: 'OVERLOADED', message: 'Server busy, retry shortly' } });
    }
    inFlight++;
    (req as { admitted?: boolean }).admitted = true;

    // 2. Rate limiting per client, shared across all gateway instances through Redis.
    const client = (req.headers['x-api-key'] as string | undefined) ?? req.ip;
    const limit = await deps.rateLimiter.take(client);
    reply.header('ratelimit-remaining', String(limit.remaining));
    if (!limit.allowed) {
      return reply.status(429).header('retry-after', String(Math.ceil(limit.retryAfterMs / 1000)))
        .send({ error: { code: 'RATE_LIMITED', message: 'Too many requests' } });
    }
  });
  app.addHook('onResponse', async (req) => {
    if ((req as { admitted?: boolean }).admitted) inFlight--;
  });

  app.post('/v1/accounts', async (req, reply) =>
    forward(reply, await deps.ledger.call('/accounts', { method: 'POST', body: req.body, idempotent: false })));

  app.get<{ Params: { id: string } }>('/v1/accounts/:id', async (req, reply) =>
    forward(reply, await deps.ledger.call(`/accounts/${encodeURIComponent(req.params.id)}`)));

  app.post('/v1/transfers', async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string') throw badRequest('Idempotency-Key header is required');
    // Because the request carries an idempotency key, retrying a POST is SAFE:
    // if the first attempt actually succeeded, the ledger replays the same result.
    const res = await deps.ledger.call<{ fromAccount?: string; toAccount?: string }>('/transfers', {
      method: 'POST', body: req.body, headers: { 'idempotency-key': key }, idempotent: true, timeoutMs: 1_500,
    });
    if (res.body?.fromAccount) {
      await Promise.all([res.body.fromAccount, res.body.toAccount].map((id) => deps.cache.invalidate(`overview:${id}`)));
    }
    return forward(reply, res);
  });

  app.get<{ Params: { id: string } }>('/v1/transfers/:id', async (req, reply) =>
    forward(reply, await deps.ledger.call(`/transfers/${encodeURIComponent(req.params.id)}`)));

  /**
   * Composition + caching: two backend calls IN PARALLEL (latency = the slower one,
   * not the sum), cached for a few seconds. Concurrent misses for the same account
   * are coalesced into one backend call per gateway instance.
   */
  app.get<{ Params: { id: string } }>('/v1/accounts/:id/overview', async (req, reply) => {
    const id = encodeURIComponent(req.params.id);
    const overview = await deps.cache.get(`overview:${id}`, async () => {
      const [account, entries] = await Promise.all([
        deps.ledger.call(`/accounts/${id}`),
        deps.ledger.call<{ items: unknown[] }>(`/accounts/${id}/entries?limit=5`),
      ]);
      if (account.status !== 200) return { status: account.status, body: account.body };
      return { status: 200, body: { account: account.body, recentEntries: entries.body.items } };
    });
    return reply.status(overview.status).send(overview.body);
  });
}
