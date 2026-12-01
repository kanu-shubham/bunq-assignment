import type { TopicName } from "../domain/topics.js";

export interface BusMessage<T = unknown> {
  topic: TopicName;
  partition: number;
  offset: number;
  key: string;
  value: T | null; // null = tombstone (compacted topics)
  timestamp: number;
  headers: Record<string, string>;
}

export type Handler<T = unknown> = (msg: BusMessage<T>) => Promise<void> | void;

export interface PublishInput<T> {
  key: string;
  value: T | null;
  timestamp?: number;
  headers?: Record<string, string>;
}

export interface TopicStats {
  topic: string;
  partitions: number;
  messages: number;  // log-end offset summed over partitions
}
export interface GroupStats {
  groupId: string;
  topic: string;
  lag: number;       // log-end minus committed, summed over partitions
}

/**
 * The slice of Kafka the platform depends on. Two implementations:
 * - MemoryBus: same semantics in-process (partitions by key hash, per-partition order,
 *   consumer groups with committed offsets, commit only after the handler resolves).
 * - KafkaBus: kafkajs against a real cluster.
 * Services only ever see this interface, so swapping is one env var.
 */
export interface Bus {
  readonly kind: "memory" | "kafka";
  start(): Promise<void>;
  stop(): Promise<void>;
  publish<T>(topic: TopicName, msgs: PublishInput<T> | PublishInput<T>[]): Promise<void>;
  /** fromBeginning=true replays the log (used by read models and to rebuild state). */
  subscribe<T>(topic: TopicName, groupId: string, handler: Handler<T>, opts?: { fromBeginning?: boolean }): Promise<void>;
  stats(): Promise<{ topics: TopicStats[]; groups: GroupStats[] }>;
}
