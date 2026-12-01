import { Kafka, logLevel, type Consumer, type Producer } from "kafkajs";
import { ALL_TOPICS, type TopicName } from "../domain/topics.js";
import type { Bus, GroupStats, Handler, PublishInput, TopicStats } from "./Bus.js";

/**
 * Real Kafka via kafkajs. Values are JSON here to keep the demo dependency-free;
 * in production telemetry.clean would be Avro with a schema registry (FULL_TRANSITIVE).
 */
export class KafkaBus implements Bus {
  readonly kind = "kafka" as const;
  private kafka: Kafka;
  private producer: Producer;
  private consumers: Consumer[] = [];
  private subscriptions: Array<{ groupId: string; topic: TopicName }> = [];

  constructor(brokers: string[]) {
    this.kafka = new Kafka({ clientId: "storesense", brokers, logLevel: logLevel.WARN });
    // Idempotent producer: retries can't create duplicates or reorder within a partition.
    this.producer = this.kafka.producer({ idempotent: true, maxInFlightRequests: 5 });
  }

  async start() {
    const admin = this.kafka.admin();
    await admin.connect();
    const existing = new Set(await admin.listTopics());
    await admin.createTopics({
      waitForLeaders: true,
      topics: ALL_TOPICS.filter(t => !existing.has(t.name)).map(t => ({
        topic: t.name,
        numPartitions: t.partitions,
        replicationFactor: 1, // single-broker dev cluster; 3 in production
        configEntries: t.compact
          ? [{ name: "cleanup.policy", value: "compact" }]
          : [{ name: "retention.ms", value: String(t.retentionMs) }],
      })),
    });
    await admin.disconnect();
    await this.producer.connect();
  }

  async stop() {
    await Promise.allSettled(this.consumers.map(c => c.disconnect()));
    await this.producer.disconnect();
  }

  async publish<T>(topic: TopicName, input: PublishInput<T> | PublishInput<T>[]) {
    const msgs = Array.isArray(input) ? input : [input];
    await this.producer.send({
      topic,
      acks: -1, // all in-sync replicas
      messages: msgs.map(m => ({
        key: m.key,
        value: m.value === null ? null : JSON.stringify(m.value),
        timestamp: String(m.timestamp ?? Date.now()),
        headers: m.headers,
      })),
    });
  }

  async subscribe<T>(topic: TopicName, groupId: string, handler: Handler<T>, opts: { fromBeginning?: boolean } = {}) {
    const consumer = this.kafka.consumer({ groupId });
    await consumer.connect();
    await consumer.subscribe({ topic, fromBeginning: opts.fromBeginning ?? false });
    this.consumers.push(consumer);
    this.subscriptions.push({ groupId, topic });
    await consumer.run({
      partitionsConsumedConcurrently: 4, // parallel across partitions, ordered within each
      eachMessage: async ({ partition, message }) => {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(message.headers ?? {})) if (v) headers[k] = v.toString();
        await handler({
          topic, partition, offset: Number(message.offset),
          key: message.key?.toString() ?? "",
          value: message.value ? (JSON.parse(message.value.toString()) as T) : null,
          timestamp: Number(message.timestamp), headers,
        });
      },
    });
  }

  async stats() {
    const admin = this.kafka.admin();
    await admin.connect();
    try {
      const topics: TopicStats[] = [];
      const ends = new Map<string, Map<number, number>>();
      for (const t of ALL_TOPICS) {
        const offs = await admin.fetchTopicOffsets(t.name);
        ends.set(t.name, new Map(offs.map(o => [o.partition, Number(o.high)])));
        topics.push({ topic: t.name, partitions: offs.length, messages: offs.reduce((s, o) => s + Number(o.high), 0) });
      }
      const groups: GroupStats[] = [];
      for (const s of this.subscriptions) {
        const [res] = await admin.fetchOffsets({ groupId: s.groupId, topics: [s.topic] });
        const end = ends.get(s.topic)!;
        const lag = (res?.partitions ?? []).reduce((sum, p) => {
          const c = Number(p.offset);
          return sum + Math.max(0, (end.get(p.partition) ?? 0) - (c < 0 ? 0 : c));
        }, 0);
        groups.push({ groupId: s.groupId, topic: s.topic, lag });
      }
      return { topics, groups };
    } finally {
      await admin.disconnect();
    }
  }
}
