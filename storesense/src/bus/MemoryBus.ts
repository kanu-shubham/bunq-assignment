import { ALL_TOPICS, type TopicName } from "../domain/topics.js";
import type { Bus, BusMessage, GroupStats, Handler, PublishInput, TopicStats } from "./Bus.js";
import { partitionFor } from "./partitioner.js";

const MAX_RETAINED_PER_PARTITION = 5_000;

class Partition {
  log: BusMessage[] = [];
  base = 0;                         // offset of log[0] after retention trimming
  waiters: Array<() => void> = [];
  get end() { return this.base + this.log.length; }

  append(m: BusMessage) {
    this.log.push(m);
    if (this.log.length > MAX_RETAINED_PER_PARTITION) {
      const drop = this.log.length - MAX_RETAINED_PER_PARTITION;
      this.log.splice(0, drop);
      this.base += drop;
    }
    const w = this.waiters; this.waiters = [];
    w.forEach(fn => fn());
  }
  at(offset: number) { return this.log[offset - this.base]; }
  waitForData() { return new Promise<void>(res => this.waiters.push(res)); }
}

class Topic {
  partitions: Partition[];
  latestByKey = new Map<string, BusMessage>(); // compaction view
  constructor(readonly name: TopicName, n: number, readonly compact: boolean) {
    this.partitions = Array.from({ length: n }, () => new Partition());
  }
}

/**
 * In-process Kafka stand-in. Keeps the guarantees the services rely on:
 * same key -> same partition -> strict order; each group has its own committed
 * offsets; an offset is committed only after the handler resolves (at-least-once);
 * a throwing handler is retried, never skipped.
 */
export class MemoryBus implements Bus {
  readonly kind = "memory" as const;
  private topics = new Map<TopicName, Topic>();
  private groups: Array<{ groupId: string; topic: Topic; committed: number[] }> = [];
  private running = false;

  constructor() {
    for (const t of ALL_TOPICS) this.topics.set(t.name, new Topic(t.name, t.partitions, t.compact));
  }

  async start() { this.running = true; }
  async stop() {
    this.running = false;
    for (const t of this.topics.values()) for (const p of t.partitions) { const w = p.waiters; p.waiters = []; w.forEach(f => f()); }
  }

  private topic(name: TopicName): Topic {
    const t = this.topics.get(name);
    if (!t) throw new Error(`unknown topic ${name}`);
    return t;
  }

  async publish<T>(name: TopicName, input: PublishInput<T> | PublishInput<T>[]) {
    const t = this.topic(name);
    for (const m of Array.isArray(input) ? input : [input]) {
      const partition = partitionFor(m.key, t.partitions.length);
      const p = t.partitions[partition]!;
      const msg: BusMessage = {
        topic: name, partition, offset: p.end, key: m.key,
        value: m.value === null ? null : structuredClone(m.value), // like serialisation: no shared references
        timestamp: m.timestamp ?? Date.now(), headers: m.headers ?? {},
      };
      p.append(msg);
      if (t.compact) {
        if (m.value === null) t.latestByKey.delete(m.key);
        else t.latestByKey.set(m.key, msg);
      }
    }
  }

  async subscribe<T>(name: TopicName, groupId: string, handler: Handler<T>, opts: { fromBeginning?: boolean } = {}) {
    const t = this.topic(name);
    const committed = t.partitions.map(p => (opts.fromBeginning ? p.base : p.end));
    this.groups.push({ groupId, topic: t, committed });

    if (opts.fromBeginning && t.compact) {
      // A compacted topic replays the latest value per key, then continues from the log end.
      for (const m of t.latestByKey.values()) await handler(m as BusMessage<T>);
      t.partitions.forEach((p, i) => (committed[i] = p.end));
    }
    t.partitions.forEach((p, i) => void this.pump(p, i, committed, handler as Handler));
  }

  private async pump(p: Partition, i: number, committed: number[], handler: Handler) {
    while (this.running) {
      if (committed[i]! < p.base) committed[i] = p.base;     // fell behind retention
      if (committed[i]! >= p.end) { await p.waitForData(); continue; }
      const msg = p.at(committed[i]!)!;
      try {
        await handler(msg);
        committed[i] = msg.offset + 1;                        // commit after success only
      } catch (err) {
        console.error(`[bus] handler failed on ${msg.topic}[${i}]@${msg.offset}, retrying`, err);
        await new Promise(r => setTimeout(r, 500));
      }
      // yield so one hot partition can't starve the event loop
      if (msg.offset % 50 === 0) await new Promise(r => setImmediate(r));
    }
  }

  async stats() {
    const topics: TopicStats[] = [...this.topics.values()].map(t => ({
      topic: t.name, partitions: t.partitions.length,
      messages: t.partitions.reduce((s, p) => s + p.end, 0),
    }));
    const groups: GroupStats[] = this.groups.map(g => ({
      groupId: g.groupId, topic: g.topic.name,
      lag: g.topic.partitions.reduce((s, p, i) => s + Math.max(0, p.end - g.committed[i]!), 0),
    }));
    return { topics, groups };
  }
}
