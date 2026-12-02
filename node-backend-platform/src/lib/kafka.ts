import { Kafka, logLevel } from 'kafkajs';
import { config } from './config.ts';

export function createKafka(clientId: string): Kafka {
  return new Kafka({
    clientId,
    brokers: config.kafkaBrokers,
    logLevel: logLevel.WARN,
    retry: { initialRetryTime: 200, retries: 8 },
  });
}

/** The event envelope every service publishes. eventId makes consumers idempotent. */
export type EventEnvelope<T = unknown> = {
  eventId: string;
  type: string;
  occurredAt: string;
  data: T;
};
