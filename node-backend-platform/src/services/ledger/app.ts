import type { FastifyInstance } from 'fastify';
import { badRequest } from '../../lib/errors.ts';
import type { LedgerService, TransferInput } from './service.ts';

const uuid = { type: 'string', format: 'uuid' } as const;
const currency = { type: 'string', pattern: '^[A-Z]{3}$' } as const;

/**
 * HTTP layer only: validation (JSON schema, compiled once by Fastify, very fast),
 * mapping results to status codes. All business rules live in LedgerService.
 */
export function registerLedgerRoutes(app: FastifyInstance, ledger: LedgerService): void {
  app.post<{ Body: { owner: string; currency: string; initialBalanceCents?: number } }>('/accounts', {
    schema: {
      body: {
        type: 'object', required: ['owner', 'currency'], additionalProperties: false,
        properties: { owner: { type: 'string', minLength: 1, maxLength: 200 }, currency, initialBalanceCents: { type: 'integer', minimum: 0 } },
      },
    },
  }, async (req, reply) => {
    const account = await ledger.createAccount({ ...req.body, initialBalanceCents: req.body.initialBalanceCents ?? 0 });
    return reply.status(201).send(account);
  });

  app.get<{ Params: { id: string } }>('/accounts/:id', { schema: { params: { type: 'object', properties: { id: uuid } } } },
    async (req) => ledger.getAccount(req.params.id));

  app.get<{ Params: { id: string }; Querystring: { limit?: number; cursor?: string } }>('/accounts/:id/entries', {
    schema: {
      params: { type: 'object', properties: { id: uuid } },
      querystring: { type: 'object', properties: { limit: { type: 'integer', minimum: 1, maximum: 100 }, cursor: { type: 'string' } } },
    },
  }, async (req) => ledger.listEntries(req.params.id, { limit: req.query.limit ?? 20, cursor: req.query.cursor }));

  app.post<{ Body: TransferInput }>('/transfers', {
    schema: {
      body: {
        type: 'object', required: ['fromAccount', 'toAccount', 'amountCents', 'currency'], additionalProperties: false,
        properties: { fromAccount: uuid, toAccount: uuid, amountCents: { type: 'integer', minimum: 1, maximum: 100_000_000_00 }, currency },
      },
    },
  }, async (req, reply) => {
    const key = req.headers['idempotency-key'];
    if (typeof key !== 'string' || key.length < 8 || key.length > 200) {
      throw badRequest('Idempotency-Key header is required (8-200 characters)');
    }
    const { transfer, replayed } = await ledger.transfer(key, req.body);
    if (replayed) reply.header('idempotent-replayed', 'true');
    const status = transfer.status === 'REJECTED' ? 422 : replayed ? 200 : 201;
    return reply.status(status).send(transfer);
  });

  app.get<{ Params: { id: string } }>('/transfers/:id', { schema: { params: { type: 'object', properties: { id: uuid } } } },
    async (req) => ledger.getTransfer(req.params.id));
}
