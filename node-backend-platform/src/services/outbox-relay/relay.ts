import type { Producer } from 'kafkajs';
import pg from 'pg';
import { withTransaction } from '../../lib/db.ts';
import { logger } from '../../lib/logger.ts';
import { backoffDelay } from '../../lib/resilience/retry.ts';

/**
 * TRANSACTIONAL OUTBOX RELAY: moves events from the outbox table to Kafka.
 *
 * Why not publish to Kafka directly from the ledger? Because "commit to Postgres,
 * then publish to Kafka" breaks when the process dies between the two: the money
 * moved and nobody was told. The outbox row commits WITH the money movement; this
 * relay publishes it afterwards, retrying until Kafka confirms.
 *
 * Guarantee: at-least-once. If we crash after Kafka confirmed but before marking the
 * rows, they are published again, so consumers must be idempotent (by eventId).
 *
 * FOR UPDATE SKIP LOCKED lets several relays run for availability: each grabs a
 * different batch instead of waiting on the same rows. (Trade-off: with several
 * relays, events for one key can be published out of order; run one active relay,
 * or partition the outbox by key, when strict per-key order matters.)
 */
export type OutboxRelayOptions = {
  pool: pg.Pool;
  producer: Producer;
  batchSize?: number;
  pollIntervalMs?: number;
  databaseUrl?: string;
};

type OutboxRow = { id: number; topic: string; key: string; payload: { eventId: string; type: string } };

export class OutboxRelay {
  private readonly pool: pg.Pool;
  private readonly producer: Producer;
  private readonly batchSize: number;
  private readonly pollIntervalMs: number;
  private readonly databaseUrl?: string;
  private running = false;
  private wake: (() => void) | null = null;
  private listener: pg.Client | null = null;
  private loopDone: Promise<void> = Promise.resolve();
  published = 0;

  constructor(opts: OutboxRelayOptions) {
    this.pool = opts.pool;
    this.producer = opts.producer;
    this.batchSize = opts.batchSize ?? 200;
    this.pollIntervalMs = opts.pollIntervalMs ?? 1_000;
    this.databaseUrl = opts.databaseUrl;
  }

  /** Publishes one batch. Returns how many events were published. */
  async publishBatch(): Promise<number> {
    return withTransaction(this.pool, async (tx) => {
      const { rows } = await tx.query<OutboxRow>(
        `select id, topic, key, payload from outbox where published_at is null
         order by id limit $1 for update skip locked`, [this.batchSize]);
      if (rows.length === 0) return 0;

      const byTopic = new Map<string, OutboxRow[]>();
      for (const row of rows) byTopic.set(row.topic, [...(byTopic.get(row.topic) ?? []), row]);
      await this.producer.sendBatch({
        topicMessages: [...byTopic].map(([topic, list]) => ({
          topic,
          messages: list.map((r) => ({
            key: r.key,
            value: JSON.stringify(r.payload),
            headers: { 'event-id': r.payload.eventId, 'event-type': r.payload.type },
          })),
        })),
      });
      // Only after Kafka acknowledged (acks=all): mark as published.
      await tx.query('update outbox set published_at = now() where id = any($1::bigint[])', [rows.map((r) => r.id)]);
      this.published += rows.length;
      return rows.length;
    });
  }

  async start(): Promise<void> {
    this.running = true;
    // LISTEN on a dedicated connection: Postgres pushes a notification on every outbox
    // insert, so events go out within milliseconds instead of waiting for the next poll.
    this.listener = new pg.Client({ connectionString: this.databaseUrl ?? process.env.DATABASE_URL ?? 'postgres://postgres@localhost:5432/platform' });
    await this.listener.connect();
    this.listener.on('notification', () => this.wake?.());
    await this.listener.query('LISTEN outbox');
    this.loopDone = this.loop();
  }

  private async loop(): Promise<void> {
    let failures = 0;
    while (this.running) {
      try {
        const n = await this.publishBatch();
        failures = 0;
        if (n === this.batchSize) continue; // more waiting: go again immediately
        await this.sleep(this.pollIntervalMs);
      } catch (err) {
        failures++;
        const delay = backoffDelay(failures, 200, 10_000);
        logger.error({ err: (err as Error).message, delay }, 'outbox publish failed, backing off');
        await this.sleep(delay);
      }
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const timer = setTimeout(done, ms);
      function done() {
        clearTimeout(timer);
        resolve();
      }
      this.wake = done;
    });
  }

  async stop(): Promise<void> {
    this.running = false;
    this.wake?.();
    await this.loopDone;
    await this.listener?.end();
  }
}
