import type { Runtime, ServiceModule } from "../../runtime.js";
import type { TopicName } from "../../domain/topics.js";
import { sleep } from "../../platform/resilience/errors.js";

/**
 * Transactional outbox relay: moves committed outbox rows to Kafka.
 *
 *  - Wakes instantly on Postgres NOTIFY (low latency), with a 1 s polling
 *    fallback in case a notification is missed.
 *  - Run as many replicas as you like: FOR UPDATE SKIP LOCKED makes each
 *    claim a disjoint set of rows. (Trade-off: two replicas can publish
 *    commands for the SAME device out of order. If per-key order matters,
 *    run one relay, or shard rows by key hash across relays.)
 *  - At-least-once: if Kafka accepts the batch but the commit marking rows
 *    as published fails, the rows are sent again. Consumers dedupe on commandId.
 */
export const outboxRelayService: ServiceModule = {
  name: "outbox-relay",
  async start(rt: Runtime) {
    const [bus, repos] = await Promise.all([rt.bus(), rt.repos()]);
    const log = rt.log.child({ component: "outbox-relay" });
    const published = rt.metrics.counter("outbox_published_total", "Outbox rows published to Kafka");
    let backlog = 0;
    rt.metrics.gauge("outbox_backlog", "Unpublished outbox rows", g => g.set(backlog));
    let stopped = false;

    const loop = async () => {
      let failures = 0;
      while (!stopped) {
        try {
          const n = await repos.outbox.claimAndPublish(200, async rows => {
            // Group by topic, keep row order: one produce request per topic.
            const byTopic = new Map<string, typeof rows>();
            for (const r of rows) byTopic.set(r.topic, [...(byTopic.get(r.topic) ?? []), r]);
            for (const [topic, rs] of byTopic) {
              await bus.publish(topic as TopicName, rs.map(r => ({ key: r.key, value: r.payload, headers: r.headers })));
            }
            await repos.commands.markSent(rows.map(r => (r.payload as { commandId?: string }).commandId).filter((x): x is string => !!x));
          });
          failures = 0;
          if (n) { published.inc({}, n); log.debug("outbox batch published", { rows: n }); continue; } // more may be waiting
          backlog = await repos.outbox.backlog();
          await repos.outbox.waitForWork(1_000);
        } catch (err) {
          failures++;
          const delay = Math.min(10_000, 200 * 2 ** failures) * Math.random();
          log.error("outbox relay failed, backing off", { err, delayMs: Math.round(delay) });
          await sleep(delay);
        }
      }
    };
    const running = loop(); // never rejects: the loop catches its own errors
    const purge = setInterval(() => repos.outbox.purgePublished(86_400_000).catch(err => log.error("outbox purge failed", { err })), 3_600_000);
    // Wait for the current claim/publish to finish before the DB pool and Kafka producer
    // are closed (their hooks run after this one). Worst case: one waitForWork(1 s) tick.
    rt.lifecycle.onShutdown("outbox-relay", async () => { stopped = true; clearInterval(purge); await running; });
    await rt.serveOps("outbox-relay");
  },
};
