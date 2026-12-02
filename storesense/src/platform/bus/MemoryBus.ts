import { ALL_TOPICS, type TopicName } from "../../domain/topics.js";
import type { BatchHandler, Bus, BusMessage, GroupStats, Handler, PublishInput, SubscribeOptions, Subscription, TopicStats } from "./Bus.js";
import { inMessageContext, traceHeaders } from "./Bus.js";
import { partitionFor } from "./partitioner.js";

const MAX_RETAINED_PER_PARTITION = 20_000;

class Partition {
  log: BusMessage[] = [];
  base = 0; // offset of log[0] after retention trimming
  waiters: Array<() => void> = [];
  get end() { return this.base + this.log.length; }
  append(m: BusMessage) {
    this.log.push(m);
    if (this.log.length > MAX_RETAINED_PER_PARTITION) {
      const drop = this.log.length - MAX_RETAINED_PER_PARTITION;
      this.log.splice(0, drop);
      this.base += drop;
    }
    this.wake();
  }
  wake() { const w = this.waiters; this.waiters = []; w.forEach(fn => fn()); }
  at(offset: number) { return this.log[offset - this.base]; }
  waitForData() { return new Promise<void>(res => this.waiters.push(res)); }
}

class Topic {
  partitions: Partition[];
  latestByKey = new Map<string, BusMessage>(); // the compaction view
  constructor(readonly name: TopicName, n: number, readonly compact: boolean) {
    this.partitions = Array.from({ length: n }, () => new Partition());
  }
}

/**
 * In-process Kafka stand-in with the same guarantees (see Bus.ts). Every
 * partition of every subscription has its own pump loop, so partitions are
 * processed concurrently and each one strictly in order.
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
    for (const t of this.topics.values()) for (const p of t.partitions) p.wake();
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
        timestamp: m.timestamp ?? Date.now(), headers: traceHeaders(m.headers),
      };
      p.append(msg);
      if (t.compact) {
        if (m.value === null) t.latestByKey.delete(m.key);
        else t.latestByKey.set(m.key, msg);
      }
    }
  }

  async subscribe<T>(name: TopicName, groupId: string, handler: Handler<T>, opts: SubscribeOptions = {}): Promise<Subscription> {
    return this.subscribeInternal(name, groupId, async batch => {
      for (const m of batch) await inMessageContext(m.headers, () => handler(m as BusMessage<T>));
    }, { ...opts, maxBatch: 1 }, handler as Handler);
  }

  async subscribeBatch<T>(name: TopicName, groupId: string, handler: BatchHandler<T>, opts: SubscribeOptions = {}): Promise<Subscription> {
    return this.subscribeInternal(name, groupId, handler as BatchHandler, { maxBatch: 500, ...opts });
  }

  private async subscribeInternal(name: TopicName, groupId: string, batchHandler: BatchHandler, opts: SubscribeOptions, single?: Handler): Promise<Subscription> {
    const t = this.topic(name);
    const committed = t.partitions.map(p => (opts.fromBeginning ? p.base : p.end));
    this.groups.push({ groupId, topic: t, committed });
    if (opts.fromBeginning && t.compact) {
      // A compacted topic replays the latest value per key, then continues from the log end.
      for (const m of t.latestByKey.values()) await (single ? single(m) : batchHandler([m]));
      t.partitions.forEach((p, i) => (committed[i] = p.end));
    }
    t.partitions.forEach((p, i) => void this.pump(p, i, committed, batchHandler, opts.maxBatch ?? 1));
    return { positions: () => new Map(committed.map((c, i) => [i, c])) };
  }

  private async pump(p: Partition, i: number, committed: number[], handler: BatchHandler, maxBatch: number) {
    while (this.running) {
      if (committed[i]! < p.base) committed[i] = p.base; // fell behind retention: data is gone
      if (committed[i]! >= p.end) { await p.waitForData(); continue; }
      const batch: BusMessage[] = [];
      for (let o = committed[i]!; o < p.end && batch.length < maxBatch; o++) batch.push(p.at(o)!);
      try {
        await handler(batch);
        committed[i] = batch.at(-1)!.offset + 1; // commit after success only
      } catch (err) {
        console.error(`[bus] handler failed on ${batch[0]!.topic}[${i}]@${batch[0]!.offset}, retrying`, err);
        await new Promise(r => setTimeout(r, 500));
      }
      await new Promise(r => setImmediate(r)); // yield so one hot partition can't starve the event loop
    }
  }

  async endOffsets(name: TopicName) {
    return new Map(this.topic(name).partitions.map((p, i) => [i, p.end]));
  }

  async stats() {
    const topics: TopicStats[] = [...this.topics.values()].map(t => ({
      topic: t.name, partitions: t.partitions.length, messages: t.partitions.reduce((s, p) => s + p.end, 0),
    }));
    const groups: GroupStats[] = this.groups.map(g => ({
      groupId: g.groupId, topic: g.topic.name,
      lag: g.topic.partitions.reduce((s, p, i) => s + Math.max(0, p.end - g.committed[i]!), 0),
    }));
    return { topics, groups };
  }
}
