import { topics } from '../lib/config.ts';
import { createKafka } from '../lib/kafka.ts';

/**
 * 6 partitions for transfers: up to 6 consumers per group can work in parallel.
 * Keyed by account, so one account's events stay in order on one partition.
 * Replication 1 because a laptop has one broker; production uses 3.
 */
export async function createTopics(): Promise<void> {
  const admin = createKafka('setup').admin();
  await admin.connect();
  try {
    const existing = new Set(await admin.listTopics());
    const wanted = [
      { topic: topics.transfers, numPartitions: 6 },
      { topic: topics.transfersDlq, numPartitions: 1 },
      { topic: topics.riskAlerts, numPartitions: 3 },
    ].filter((t) => !existing.has(t.topic));
    if (wanted.length) {
      await admin.createTopics({ topics: wanted.map((t) => ({ ...t, replicationFactor: Number(process.env.KAFKA_REPLICATION ?? 1) })), waitForLeaders: true });
    }
  } finally {
    await admin.disconnect();
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await createTopics();
  console.log('Topics ready');
}
