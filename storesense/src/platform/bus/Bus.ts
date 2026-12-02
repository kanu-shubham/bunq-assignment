import { childOf, currentContext, parseTraceparent, runWithContext, toTraceparent } from "../context.js";
import type { Logger } from "../log.js";
import { sleep } from "../resilience/errors.js";
import type { TopicName } from "../../domain/topics.js";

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
export type BatchHandler<T = unknown> = (msgs: BusMessage<T>[]) => Promise<void>;

export interface PublishInput<T> {
  key: string;
  value: T | null;
  timestamp?: number;
  headers?: Record<string, string>;
}

export interface TopicStats { topic: string; partitions: number; messages: number }
export interface GroupStats { groupId: string; topic: string; lag: number }

export interface SubscribeOptions { fromBeginning?: boolean; maxBatch?: number }

/** Handle to a running subscription. positions = next offset to read, per partition. */
export interface Subscription { positions(): Map<number, number> }

/**
 * The slice of Kafka the platform depends on. Two implementations with the
 * same guarantees: MemoryBus (in-process, zero infrastructure) and KafkaBus.
 *  - same key -> same partition -> strict order
 *  - each consumer group has its own committed offsets
 *  - an offset is committed only after the handler resolves (at-least-once)
 *  - a throwing handler is retried, never skipped
 */
export interface Bus {
  readonly kind: "memory" | "kafka";
  start(): Promise<void>;
  stop(): Promise<void>;
  publish<T>(topic: TopicName, msgs: PublishInput<T> | PublishInput<T>[]): Promise<void>;
  subscribe<T>(topic: TopicName, groupId: string, handler: Handler<T>, opts?: SubscribeOptions): Promise<Subscription>;
  /** Batch consumption: the handler gets up to maxBatch messages from one partition, in order. */
  subscribeBatch<T>(topic: TopicName, groupId: string, handler: BatchHandler<T>, opts?: SubscribeOptions): Promise<Subscription>;
  endOffsets(topic: TopicName): Promise<Map<number, number>>;
  stats(): Promise<{ topics: TopicStats[]; groups: GroupStats[] }>;
}

/** Add the current trace context to outgoing message headers (unless one is set). */
export function traceHeaders(h: Record<string, string> = {}): Record<string, string> {
  const ctx = currentContext();
  return ctx && !h.traceparent ? { ...h, traceparent: toTraceparent(ctx) } : h;
}

/** Run a message handler inside a child span of the producer's trace. */
export function inMessageContext<T>(headers: Record<string, string>, fn: () => T): T {
  return runWithContext(childOf(parseTraceparent(headers.traceparent)), fn);
}

/**
 * Block until a subscription has read everything that existed when we
 * started (the end offsets at call time). Used to bootstrap reference tables
 * (the device registry) BEFORE processing the stream that joins against them,
 * which is what Kafka Streams does for a GlobalKTable. Without it, events
 * that arrive during startup are joined against a half-loaded table.
 */
export async function waitForCatchUp(bus: Bus, topic: TopicName, sub: Subscription, o: { timeoutMs: number; log: Logger }) {
  const end = await bus.endOffsets(topic);
  const deadline = Date.now() + o.timeoutMs;
  for (;;) {
    const pos = sub.positions();
    const behind = [...end].filter(([p, e]) => e > 0 && (pos.get(p) ?? 0) < e);
    if (!behind.length) return true;
    if (Date.now() > deadline) {
      o.log.error("catch-up timed out; continuing with a partial view", { topic, partitionsBehind: behind.length });
      return false;
    }
    await sleep(25);
  }
}
