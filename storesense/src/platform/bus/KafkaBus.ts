import { Kafka, logLevel, type Admin, type Consumer, type KafkaMessage, type Producer } from "kafkajs";
import { ALL_TOPICS, type TopicName } from "../../domain/topics.js";
import type { Logger } from "../log.js";
import type { BatchHandler, Bus, BusMessage, GroupStats, Handler, PublishInput, SubscribeOptions, Subscription, TopicStats } from "./Bus.js";
import { inMessageContext, traceHeaders } from "./Bus.js";

/**
 * Real Kafka via kafkajs.
 *
 * Notes a reviewer will ask about:
 *  - Producer: idempotent (broker de-duplicates retries using producer id +
 *    sequence numbers) and acks=all. kafkajs is only safe with ONE in-flight
 *    request when idempotent, so that's what we use; batching comes from
 *    sending many messages per request (see the Batcher in the bridge).
 *  - kafkajs is unmaintained; for new production work consider
 *    @confluentinc/kafka-javascript (librdkafka, kafkajs-compatible API).
 *  - Values are JSON. In production telemetry would be Avro/Protobuf with a
 *    schema registry. Registry values come from Debezium as plain JSON rows.
 */
export class KafkaBus implements Bus {
  readonly kind = "kafka" as const;
  private kafka: Kafka;
  private producer: Producer;
  private admin: Admin;
  private consumers: Consumer[] = [];
  private viewGroups: string[] = [];

  constructor(brokers: string[], private log: Logger, private clientId = "storesense") {
    this.kafka = new Kafka({ clientId, brokers, logLevel: logLevel.WARN, retry: { retries: 8 } });
    this.producer = this.kafka.producer({ idempotent: true, maxInFlightRequests: 1, allowAutoTopicCreation: false });
    this.admin = this.kafka.admin();
  }

  async start() {
    await this.admin.connect();
    const existing = new Set(await this.admin.listTopics());
    const missing = ALL_TOPICS.filter(t => !existing.has(t.name));
    if (missing.length) {
      await this.admin.createTopics({
        waitForLeaders: true,
        topics: missing.map(t => ({
          topic: t.name,
          numPartitions: t.partitions,
          replicationFactor: Number(process.env.KAFKA_REPLICATION_FACTOR ?? 1), // 3 in production, with min.insync.replicas=2
          configEntries: t.compact
            ? [{ name: "cleanup.policy", value: "compact" }, { name: "min.compaction.lag.ms", value: "60000" }]
            : [{ name: "retention.ms", value: String(t.retentionMs) }],
        })),
      }).catch(err => { if (!String(err).includes("already exists")) throw err; }); // another service won the race
    }
    await this.producer.connect();
  }

  async stop() {
    await Promise.allSettled(this.consumers.map(c => c.disconnect())); // leaves the group cleanly -> fast rebalance
    // Per-process view groups are never reused: delete them instead of leaving orphans behind.
    if (this.viewGroups.length) await this.admin.deleteGroups(this.viewGroups).catch(err => this.log.warn("could not delete view groups", { err }));
    await this.producer.disconnect();
    await this.admin.disconnect();
  }

  async publish<T>(topic: TopicName, input: PublishInput<T> | PublishInput<T>[]) {
    const msgs = Array.isArray(input) ? input : [input];
    if (!msgs.length) return;
    await this.producer.send({
      topic,
      acks: -1,
      messages: msgs.map(m => ({
        key: m.key,
        value: m.value === null ? null : typeof m.value === "string" ? m.value : JSON.stringify(m.value),
        timestamp: String(m.timestamp ?? Date.now()),
        headers: traceHeaders(m.headers),
      })),
    });
  }

  private toBus<T>(topic: TopicName, partition: number, m: KafkaMessage): BusMessage<T> {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(m.headers ?? {})) if (v !== undefined) headers[k] = Array.isArray(v) ? String(v[0]) : String(v);
    let value: T | null = null;
    if (m.value) {
      const s = m.value.toString();
      try { value = JSON.parse(s) as T; } catch { value = s as T; } // raw telemetry may be malformed on purpose
    }
    return { topic, partition, offset: Number(m.offset), key: m.key?.toString() ?? "", value, timestamp: Number(m.timestamp), headers };
  }

  private async consumer(topic: TopicName, groupId: string, fromBeginning: boolean) {
    // sessionTimeout = how long a member can be silent before the group declares it dead and
    // rebalances. A crashed (kill -9) consumer's partitions sit idle for up to this long. Shorter
    // detects failures faster but risks needless rebalances during GC pauses or slow batches.
    // (A graceful shutdown leaves the group immediately, with no wait.)
    const sessionTimeout = Number(process.env.KAFKA_SESSION_TIMEOUT_MS ?? 10_000);
    const c = this.kafka.consumer({ groupId, sessionTimeout, heartbeatInterval: Math.floor(sessionTimeout / 3), allowAutoTopicCreation: false });
    await c.connect();
    await c.subscribe({ topic, fromBeginning });
    this.consumers.push(c);
    if (groupId.startsWith("view.")) this.viewGroups.push(groupId);
    c.on(c.events.CRASH, e => this.log.error("kafka consumer crashed", { groupId, topic, err: e.payload.error }));
    return c;
  }

  async subscribe<T>(topic: TopicName, groupId: string, handler: Handler<T>, opts: SubscribeOptions = {}): Promise<Subscription> {
    const positions = new Map<number, number>();
    const c = await this.consumer(topic, groupId, opts.fromBeginning ?? false);
    await c.run({
      partitionsConsumedConcurrently: 4, // parallel across partitions, ordered within each
      eachMessage: async ({ partition, message }) => {
        const m = this.toBus<T>(topic, partition, message);
        await inMessageContext(m.headers, () => handler(m));
        positions.set(partition, m.offset + 1);
      },
    });
    return { positions: () => positions };
  }

  async subscribeBatch<T>(topic: TopicName, groupId: string, handler: BatchHandler<T>, opts: SubscribeOptions = {}): Promise<Subscription> {
    const positions = new Map<number, number>();
    const max = opts.maxBatch ?? 500;
    const c = await this.consumer(topic, groupId, opts.fromBeginning ?? false);
    await c.run({
      partitionsConsumedConcurrently: 4,
      eachBatchAutoResolve: false,
      eachBatch: async ({ batch, resolveOffset, heartbeat, commitOffsetsIfNecessary, isRunning, isStale }) => {
        for (let i = 0; i < batch.messages.length; i += max) {
          if (!isRunning() || isStale()) return; // rebalance in progress: stop, the new owner continues
          const chunk = batch.messages.slice(i, i + max).map(m => this.toBus<T>(topic, batch.partition, m));
          await handler(chunk);
          const last = chunk.at(-1)!.offset;
          resolveOffset(String(last));
          positions.set(batch.partition, last + 1);
          await heartbeat();              // long batches must keep the group membership alive
          await commitOffsetsIfNecessary();
        }
      },
    });
    return { positions: () => positions };
  }

  async endOffsets(topic: TopicName) {
    const offs = await this.admin.fetchTopicOffsets(topic);
    return new Map(offs.map(o => [o.partition, Number(o.high)]));
  }

  async stats() {
    const topics: TopicStats[] = [];
    const ends = new Map<string, Map<number, number>>();
    for (const t of ALL_TOPICS) {
      const e = await this.endOffsets(t.name);
      ends.set(t.name, e);
      topics.push({ topic: t.name, partitions: e.size, messages: [...e.values()].reduce((s, x) => s + x, 0) });
    }
    // Cluster-wide: every consumer group (not just this process's), so any
    // service can show the lag of the whole pipeline. Lag = end offset - committed offset.
    const groups: GroupStats[] = [];
    const { groups: all } = await this.admin.listGroups();
    for (const g of all.filter(x => x.protocolType === "consumer" && !x.groupId.startsWith("view.") && !x.groupId.startsWith("connect-"))) {
      const res = await this.admin.fetchOffsets({ groupId: g.groupId });
      for (const t of res) {
        const end = ends.get(t.topic);
        if (!end) continue;
        const lag = t.partitions.reduce((sum, p) => { const c = Number(p.offset); return sum + Math.max(0, (end.get(p.partition) ?? 0) - (c < 0 ? 0 : c)); }, 0);
        groups.push({ groupId: g.groupId, topic: t.topic, lag });
      }
    }
    return { topics, groups };
  }
}
