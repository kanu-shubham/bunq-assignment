import type { IHeaders, Producer } from 'kafkajs';
import type pg from 'pg';
import { topics } from '../../lib/config.ts';
import { withTransaction } from '../../lib/db.ts';
import type { EventEnvelope } from '../../lib/kafka.ts';
import { logger } from '../../lib/logger.ts';
import { eventsProcessed } from '../../lib/metrics.ts';
import { retry } from '../../lib/resilience/retry.ts';
import type { TransferEvent } from '../ledger/service.ts';

/**
 * IDEMPOTENT CONSUMER with RETRIES and a DEAD-LETTER QUEUE.
 *
 * Kafka delivers at-least-once (and our outbox relay may publish twice), so the same
 * event can arrive more than once. We insert (consumer, eventId) into processed_events
 * IN THE SAME TRANSACTION as the side effect. If the row already exists, the event was
 * handled: skip it. Exactly-once effect, built on at-least-once delivery.
 *
 * Temporary failures (database blip) are retried with backoff. A message that still
 * fails, or can't even be parsed, goes to the DLQ topic with the error, and the
 * consumer moves on: one bad message must never block the partition.
 */
export type IncomingMessage = { topic: string; partition: number; offset: string; key: Buffer | null; value: Buffer | null; headers?: IHeaders };
export type Outcome = 'processed' | 'duplicate' | 'dead_lettered';

export class Notifier {
  private readonly pool: pg.Pool;
  private readonly dlqProducer: Producer;
  private readonly consumerName: string;
  private readonly maxAttempts: number;
  /** Test hook: throw from here to simulate failures. */
  failureInjector?: (event: EventEnvelope<TransferEvent>, attempt: number) => void;

  constructor(opts: { pool: pg.Pool; dlqProducer: Producer; consumerName?: string; maxAttempts?: number }) {
    this.pool = opts.pool;
    this.dlqProducer = opts.dlqProducer;
    this.consumerName = opts.consumerName ?? 'notifier';
    this.maxAttempts = opts.maxAttempts ?? 3;
  }

  async handle(message: IncomingMessage): Promise<Outcome> {
    let event: EventEnvelope<TransferEvent>;
    try {
      event = JSON.parse(message.value?.toString() ?? '');
      if (!event.eventId || !event.data?.transferId) throw new Error('missing eventId or data');
    } catch (err) {
      return this.deadLetter(message, `unparseable: ${(err as Error).message}`);
    }

    try {
      const outcome = await retry(
        (attempt) => {
          this.failureInjector?.(event, attempt);
          return this.apply(event);
        },
        { attempts: this.maxAttempts, baseMs: 50, maxMs: 1_000, onRetry: (err, attempt) => logger.warn({ err: (err as Error).message, attempt, eventId: event.eventId }, 'retrying event') },
      );
      eventsProcessed.inc({ consumer: this.consumerName, outcome });
      return outcome;
    } catch (err) {
      return this.deadLetter(message, `failed after ${this.maxAttempts} attempts: ${(err as Error).message}`);
    }
  }

  private async apply(event: EventEnvelope<TransferEvent>): Promise<'processed' | 'duplicate'> {
    return withTransaction(this.pool, async (tx) => {
      const { rowCount } = await tx.query(
        'insert into processed_events (consumer, event_id) values ($1, $2) on conflict do nothing',
        [this.consumerName, event.eventId]);
      if (rowCount === 0) return 'duplicate';

      const d = event.data;
      const amount = (d.amountCents / 100).toFixed(2);
      if (event.type === 'transfer.completed') {
        await tx.query(
          'insert into notifications (event_id, account_id, message) values ($1, $2, $3), ($1, $4, $5)',
          [event.eventId, d.fromAccount, `You sent ${amount} ${d.currency}`, d.toAccount, `You received ${amount} ${d.currency}`]);
      } else {
        await tx.query('insert into notifications (event_id, account_id, message) values ($1, $2, $3)',
          [event.eventId, d.fromAccount, `Your transfer of ${amount} ${d.currency} was declined (${d.reason})`]);
      }
      return 'processed';
    });
  }

  private async deadLetter(message: IncomingMessage, reason: string): Promise<Outcome> {
    logger.error({ reason, partition: message.partition, offset: message.offset }, 'sending message to DLQ');
    await this.dlqProducer.send({
      topic: topics.transfersDlq,
      messages: [{
        key: message.key,
        value: message.value,
        headers: { ...message.headers, 'dlq-reason': reason, 'dlq-source': `${message.topic}-${message.partition}@${message.offset}` },
      }],
    });
    eventsProcessed.inc({ consumer: this.consumerName, outcome: 'dead_lettered' });
    return 'dead_lettered';
  }
}
