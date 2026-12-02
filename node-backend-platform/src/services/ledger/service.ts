import { createHash, randomUUID } from 'node:crypto';
import type pg from 'pg';
import { topics } from '../../lib/config.ts';
import { isUniqueViolation, withTransaction, type Tx } from '../../lib/db.ts';
import { badRequest, conflict, notFound } from '../../lib/errors.ts';
import type { EventEnvelope } from '../../lib/kafka.ts';
import { decodeCursor, encodeCursor } from '../../lib/pagination.ts';

export type Account = { id: string; owner: string; currency: string; balanceCents: number; createdAt: string };

export type TransferInput = { fromAccount: string; toAccount: string; amountCents: number; currency: string };

export type Transfer = TransferInput & {
  id: string;
  status: 'COMPLETED' | 'REJECTED';
  reason: string | null;
  createdAt: string;
};

export type TransferEvent = Pick<Transfer, 'fromAccount' | 'toAccount' | 'amountCents' | 'currency' | 'status' | 'reason'> & { transferId: string };

type Queryable = pg.Pool | Tx;

const TRANSFER_COLUMNS = `id, from_account as "fromAccount", to_account as "toAccount", amount_cents as "amountCents",
  currency, status, reason, created_at as "createdAt", request_hash as "requestHash"`;

export class LedgerService {
  private readonly pool: pg.Pool;

  constructor(pool: pg.Pool) {
    this.pool = pool;
  }

  async createAccount(input: { owner: string; currency: string; initialBalanceCents: number }): Promise<Account> {
    const { rows } = await this.pool.query<Account>(
      `insert into accounts (id, owner, currency, balance_cents) values ($1, $2, $3, $4)
       returning id, owner, currency, balance_cents as "balanceCents", created_at as "createdAt"`,
      [randomUUID(), input.owner, input.currency, input.initialBalanceCents],
    );
    return rows[0]!;
  }

  async getAccount(id: string): Promise<Account> {
    const { rows } = await this.pool.query<Account>(
      `select id, owner, currency, balance_cents as "balanceCents", created_at as "createdAt" from accounts where id = $1`, [id]);
    if (!rows[0]) throw notFound('Account');
    return rows[0];
  }

  /**
   * Moves money exactly once per idempotency key, even with concurrent duplicates.
   * Returns replayed=true when the key was seen before (same result, nothing moved).
   */
  async transfer(idempotencyKey: string, input: TransferInput): Promise<{ transfer: Transfer; replayed: boolean }> {
    if (input.fromAccount === input.toAccount) throw badRequest('fromAccount and toAccount must differ');
    const requestHash = hashRequest(input);
    try {
      return await withTransaction(this.pool, async (tx) => {
        const existing = await this.findByKey(tx, idempotencyKey);
        if (existing) return { transfer: checkReplay(existing, requestHash), replayed: true };

        // Lock both rows, always in id order. Two transfers A→B and B→A that each
        // locked "their" source first would wait for each other forever (deadlock).
        const { rows } = await tx.query<{ id: string; currency: string; balance_cents: number }>(
          'select id, currency, balance_cents from accounts where id = any($1::uuid[]) order by id for update',
          [[input.fromAccount, input.toAccount]],
        );
        const from = rows.find((r) => r.id === input.fromAccount);
        const to = rows.find((r) => r.id === input.toAccount);
        if (!from) throw notFound('Source account');
        if (!to) throw notFound('Destination account');

        let status: Transfer['status'] = 'COMPLETED';
        let reason: string | null = null;
        if (from.currency !== input.currency || to.currency !== input.currency) {
          status = 'REJECTED';
          reason = 'CURRENCY_MISMATCH';
        } else if (from.balance_cents < input.amountCents) {
          status = 'REJECTED';
          reason = 'INSUFFICIENT_FUNDS';
        }

        const id = randomUUID();
        const { rows: inserted } = await tx.query<Transfer>(
          `insert into transfers (id, idempotency_key, request_hash, from_account, to_account, amount_cents, currency, status, reason)
           values ($1, $2, $3, $4, $5, $6, $7, $8, $9) returning ${TRANSFER_COLUMNS}`,
          [id, idempotencyKey, requestHash, input.fromAccount, input.toAccount, input.amountCents, input.currency, status, reason],
        );

        if (status === 'COMPLETED') {
          await tx.query(
            `insert into ledger_entries (transfer_id, account_id, amount_cents) values ($1, $2, $3), ($1, $4, $5)`,
            [id, input.fromAccount, -input.amountCents, input.toAccount, input.amountCents],
          );
          await tx.query(
            `update accounts set balance_cents = balance_cents + case when id = $1 then $3::bigint else -$3::bigint end
             where id in ($1, $2)`,
            [input.toAccount, input.fromAccount, input.amountCents],
          );
        }

        const event: EventEnvelope<TransferEvent> = {
          eventId: randomUUID(),
          type: status === 'COMPLETED' ? 'transfer.completed' : 'transfer.rejected',
          occurredAt: new Date().toISOString(),
          data: { transferId: id, fromAccount: input.fromAccount, toAccount: input.toAccount, amountCents: input.amountCents, currency: input.currency, status, reason },
        };
        await tx.query('insert into outbox (topic, key, payload) values ($1, $2, $3)', [topics.transfers, input.fromAccount, event]);

        return { transfer: strip(inserted[0]!), replayed: false };
      });
    } catch (err) {
      // A concurrent request with the same key committed first: the unique index stopped us.
      if (isUniqueViolation(err, 'transfers_idempotency_key_key')) {
        const winner = await this.findByKey(this.pool, idempotencyKey);
        if (winner) return { transfer: checkReplay(winner, requestHash), replayed: true };
      }
      throw err;
    }
  }

  async getTransfer(id: string): Promise<Transfer> {
    const { rows } = await this.pool.query<Transfer & { requestHash: string }>(`select ${TRANSFER_COLUMNS} from transfers where id = $1`, [id]);
    if (!rows[0]) throw notFound('Transfer');
    return strip(rows[0]);
  }

  /** Keyset pagination over an account's ledger entries, newest first. */
  async listEntries(accountId: string, opts: { limit: number; cursor?: string }) {
    await this.getAccount(accountId);
    const after = opts.cursor ? decodeCursor<{ id: number }>(opts.cursor).id : null;
    const { rows } = await this.pool.query<{ id: number; transferId: string; amountCents: number; createdAt: string }>(
      `select id, transfer_id as "transferId", amount_cents as "amountCents", created_at as "createdAt"
       from ledger_entries where account_id = $1 and ($2::bigint is null or id < $2)
       order by id desc limit $3`,
      [accountId, after, opts.limit + 1],
    );
    const hasMore = rows.length > opts.limit;
    const items = rows.slice(0, opts.limit);
    return { items, nextCursor: hasMore ? encodeCursor({ id: items[items.length - 1]!.id }) : null };
  }

  private async findByKey(db: Queryable, key: string) {
    const { rows } = await db.query<Transfer & { requestHash: string }>(
      `select ${TRANSFER_COLUMNS} from transfers where idempotency_key = $1`, [key]);
    return rows[0];
  }
}

function hashRequest(input: TransferInput): string {
  return createHash('sha256')
    .update(JSON.stringify([input.fromAccount, input.toAccount, input.amountCents, input.currency]))
    .digest('hex');
}

/** Same key with a different body is a client bug: refuse instead of silently replaying. */
function checkReplay(existing: Transfer & { requestHash: string }, requestHash: string): Transfer {
  if (existing.requestHash !== requestHash) throw conflict('Idempotency-Key was already used with a different request');
  return strip(existing);
}

function strip(row: Transfer & { requestHash?: string }): Transfer {
  const { requestHash: _ignored, ...transfer } = row;
  return transfer;
}
