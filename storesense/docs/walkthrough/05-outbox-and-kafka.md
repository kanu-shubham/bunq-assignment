# 5. Outbox relay and Kafka

Files:
- `src/services/outbox-relay/service.ts`: the relay loop
- `src/data/pg/commands.ts` (`pgOutboxRepo`): claiming rows with `SKIP LOCKED`, `LISTEN/NOTIFY`
- `src/platform/bus/KafkaBus.ts`: producing and consuming with kafkajs

The Defrost command is committed in Postgres, together with an outbox row. Nothing has gone to Kafka yet. This chapter moves it there, **at least once, without ever losing it**.

**One bug was fixed while writing this chapter:** the relay's shutdown didn't wait for the work in progress (lines 52–57).

## Waking up: `LISTEN/NOTIFY` (`pgOutboxRepo`, lines 59–81)

```ts
61 let listener: pg.Client | null = null;
69 const c = new pg.Client({ connectionString: url, application_name: "outbox-listener" });
70 c.on("notification", wake);
71 c.on("error", err => { log.warn("outbox listener lost, reconnecting", { err }); listener = null; setTimeout(connectListener, 1_000); });
72 await c.connect();
73 await c.query("LISTEN outbox");
75 wake(); // rows may have arrived while we were disconnected
```

- **Beginner:** open a separate database connection and ask Postgres to "call me" whenever someone writes to the outbox. If the connection breaks, reconnect a second later.
- **Staff:**
  - A trigger runs `pg_notify('outbox')` on every insert (in `migrations/002_commands_outbox.sql`), and Postgres delivers it **only after the transaction commits**. The relay can never see an uncommitted command.
  - `LISTEN` needs its **own** long-lived connection (not from the pool): a pooled connection is handed to other code and would lose the subscription.
  - Line 75: after reconnecting, wake up once anyway. Notifications sent while we were disconnected are **gone**: `NOTIFY` is fire-and-forget, not a queue. That's why the loop also polls every second (below). **Use NOTIFY to be fast; never rely on it to be correct.**
  - `application_name` makes this connection easy to spot in `pg_stat_activity`.

## Claiming rows safely (`pgOutboxRepo.claimAndPublish`, lines 84–97)

```ts
85 return withTx(pool, async c => {
88   const r = await c.query(`SELECT id, topic, message_key, payload, headers FROM outbox
90      WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`, [limit]);
91   if (!r.rows.length) return 0;
93   await publish(rows);
94   await c.query("UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])", [rows.map(x => x.id)]);
95   return rows.length;
```

- **Beginner:** inside a transaction: pick up to 200 unsent rows, oldest first, and lock them. Send them to Kafka. Mark them as sent. Commit.
- **Staff:** five ideas in eight lines:
  1. **`FOR UPDATE` locks the chosen rows** until commit, so nobody else processes them.
  2. **`SKIP LOCKED`** makes a second relay instance *skip* locked rows and take the next ones, instead of waiting. N relays split the work with no coordinator, no ZooKeeper, no Redis lock. This turns a Postgres table into a reliable work queue (the same trick used by job systems like graphile-worker and Oban). The contract test runs 3 relays at once: 40 rows published, zero duplicates.
  3. **The partial index** `outbox_unpublished_idx ... WHERE published_at IS NULL` keeps this query fast even with millions of already-published rows: the index contains only the unsent ones.
  4. **Publish before marking.** If Kafka fails, `publish` throws, the transaction rolls back, and the rows stay unsent for the next attempt. Nothing is lost.
  5. **The price is at-least-once.** If Kafka accepts the batch but the `UPDATE` or `COMMIT` then fails, the rows are sent **again**. Consumers must dedupe (on `commandId`). Exactly-once delivery isn't possible here; exactly-once *effect* is.

  **Trade-offs to state in an interview:**
  - The transaction (and its row locks and connection) stays open while waiting for Kafka. If Kafka is slow, connections pile up. Keep batches small and the producer timeout short.
  - Two relays can publish two commands for the **same device out of order** (relay A takes row 1, relay B takes row 2 and finishes first). If order per key matters, run one relay, or partition rows by key hash across relays.
  - The alternative is **Debezium's outbox router**: CDC reads the outbox table from the WAL. No polling and no locks, but more infrastructure.

```ts
98  waitForWork(maxWaitMs) {
99    return new Promise(resolve => {
100     const t = setTimeout(resolve, maxWaitMs); // polling fallback if a NOTIFY is ever missed
101     waiters.push(() => { clearTimeout(t); resolve(); });
```

- **Beginner:** wait until either a notification arrives or one second passes, whichever comes first.
- **Staff:** "push for speed, poll for safety". The command reaches Kafka within milliseconds normally (NOTIFY), and within one second in the worst case (polling).

```ts
105 const r = await pool.query("DELETE FROM outbox WHERE published_at < now() - make_interval(secs => $1)", [olderThanMs / 1000]);
```

- **Beginner:** delete rows that were sent more than a day ago.
- **Staff:** without cleanup, the outbox grows forever. Keeping a day of sent rows helps debugging ("was it published, and when?"). At high volume, delete in small batches (`LIMIT` via a subquery) or partition the table by day and drop old partitions, exactly like telemetry (chapter 8).

## The relay loop (`src/services/outbox-relay/service.ts`, lines 27–57)

```ts
29 while (!stopped) {
31   const n = await repos.outbox.claimAndPublish(200, async rows => {
33     const byTopic = new Map<string, typeof rows>();
34     for (const r of rows) byTopic.set(r.topic, [...(byTopic.get(r.topic) ?? []), r]);
35     for (const [topic, rs] of byTopic) {
36       await bus.publish(topic as TopicName, rs.map(r => ({ key: r.key, value: r.payload, headers: r.headers })));
37     }
38     await repos.commands.markSent(rows.map(r => (r.payload as { commandId?: string }).commandId).filter(...));
39   });
```

- **Beginner:** forever: claim up to 200 rows, group them by Kafka topic, send each group in one request, then mark the commands as "sent".
- **Staff:**
  - **One produce request per topic**, not per row: batching (the same lesson as everywhere in this codebase).
  - **Order is kept within a topic**: rows come out in `id` order and `Map` keeps insertion order.
  - The `headers` include the `traceparent` saved by the command API, so the trace continues across this asynchronous gap.
  - Line 38 runs on another connection (outside the claim transaction). It only updates a status for display, so that's fine. If it fails, the whole claim rolls back and the rows are re-sent: harmless with at-least-once.
  - Staff nit: line 34 copies the array for every row (O(n²)). With 200 rows it doesn't matter; at large batch sizes you'd `push` into an existing array.

```ts
40 failures = 0;
41 if (n) { published.inc({}, n); ...; continue; } // more may be waiting
42 backlog = await repos.outbox.backlog();
43 await repos.outbox.waitForWork(1_000);
```

- **Beginner:** if rows were sent, go again immediately (there may be more). If none, update the "backlog" number and wait.
- **Staff:** **drain fast, sleep when idle.** After an outage with 10,000 waiting rows, the loop processes batch after batch without pausing. `outbox_backlog` is the metric to alert on: if it grows, events are stuck in the database.

```ts
44 } catch (err) {
45   failures++;
46   const delay = Math.min(10_000, 200 * 2 ** failures) * Math.random();
48   await sleep(delay);
```

- **Beginner:** if something fails (Kafka or the database is down), wait a bit longer each time before trying again, up to 10 seconds.
- **Staff:** exponential backoff with full jitter. Without a delay, the loop would spin, flooding the logs and burning CPU while Postgres or Kafka is down. Without jitter, every relay instance would retry at the same instant. `failures` resets after a success (line 40).

```ts
52 const running = loop(); // never rejects: the loop catches its own errors
56 rt.lifecycle.onShutdown("outbox-relay", async () => { stopped = true; clearInterval(purge); await running; });
```

- **Beginner:** start the loop, and on shutdown, ask it to stop and wait until it actually has.
- **Staff:** **fixed while writing this chapter.** The original hook only set `stopped = true` without waiting. Shutdown hooks run in reverse registration order, so the database pool and Kafka producer (registered earlier) closed **next**, while a claim transaction could still be running. The result was an error on every deploy, and a publish cut off half-way. Rule: **a shutdown hook must wait for the work it's stopping.** The worst-case wait is one `waitForWork` tick (1 s), well within the hook timeout.

## Kafka: the producer (`src/platform/bus/KafkaBus.ts`)

```ts
29 this.kafka = new Kafka({ clientId, brokers, logLevel: logLevel.WARN, retry: { retries: 8 } });
30 this.producer = this.kafka.producer({ idempotent: true, maxInFlightRequests: 1, allowAutoTopicCreation: false });
```

- **Beginner:** connect to Kafka. The producer is "idempotent", sends one request at a time, and never creates topics by accident.
- **Staff:**
  - **Idempotent producer:** Kafka gives the producer an id and numbers every message per partition. If a network retry resends a batch Kafka already stored, the broker recognises the sequence number and drops the duplicate. That removes duplicates caused by *producer retries*. It doesn't help with application-level resends (the outbox case above): those need consumer-side dedupe.
  - **`maxInFlightRequests: 1`** because kafkajs is only safe with one in-flight request when idempotent (the Java client allows up to 5). With more, a failed request followed by a successful later one could reorder messages. Throughput comes from batching many messages per request instead.
  - **`allowAutoTopicCreation: false`:** a typo in a topic name should fail loudly, not silently create a topic with default settings that nobody reads.
  - `clientId` per service shows up in broker logs and quotas.

```ts
39 await this.admin.createTopics({ waitForLeaders: true, topics: missing.map(t => ({
43   numPartitions: t.partitions,
44   replicationFactor: Number(process.env.KAFKA_REPLICATION_FACTOR ?? 1), // 3 in production, with min.insync.replicas=2
45   configEntries: t.compact ? [{ name: "cleanup.policy", value: "compact" }, ...] : [{ name: "retention.ms", value: ... }],
```

- **Beginner:** create any missing topics, with the right number of partitions, copies and cleanup rule.
- **Staff:** topics are **declared in code** (`src/domain/topics.ts`), so every environment gets the same settings. In large companies topics are usually managed separately (Terraform, a platform team) and apps aren't allowed to create them. **Replication 3 + `min.insync.replicas=2` + `acks=all`** means a write survives one broker dying, which is the standard production setup. Here it's 1 because there's one broker.

```ts
62 async publish<T>(topic: TopicName, input: PublishInput<T> | PublishInput<T>[]) {
67   acks: -1,
```

- **Beginner:** send messages and wait until Kafka confirms.
- **Staff:** `acks: -1` (= `all`): the leader replies only after every in-sync replica has the message. `acks: 1` is faster but loses data if the leader dies right after replying. When `publish` resolves, the data is durable, which is exactly the promise the outbox relies on before marking rows sent.

## Kafka: consumers (lines 87–135)

```ts
93 const sessionTimeout = Number(process.env.KAFKA_SESSION_TIMEOUT_MS ?? 10_000);
94 const c = this.kafka.consumer({ groupId, sessionTimeout, heartbeatInterval: Math.floor(sessionTimeout / 3), allowAutoTopicCreation: false });
```

- **Beginner:** create a consumer in a group. If it's silent for 10 seconds, the group assumes it died and gives its partitions to someone else.
- **Staff:** **measured in the chaos tests:** after `kill -9`, the partitions of the dead consumer sat idle for up to this timeout (21 s with the old 30 s default). Shorter means faster recovery, but more false "deaths" during long GC pauses or slow batches, which cause needless rebalances. A graceful shutdown leaves the group immediately and avoids the wait. The heartbeat interval is a third of the timeout, the usual rule.

```ts
107 partitionsConsumedConcurrently: 4, // parallel across partitions, ordered within each
111 positions.set(partition, m.offset + 1);
```

- **Beginner:** process up to 4 partitions at the same time, and remember how far we got in each.
- **Staff:** this is how a single Node process uses Kafka's parallelism: different partitions run concurrently, while messages *within* a partition stay strictly in order. `positions` (next offset to read) powers the registry bootstrap (`waitForCatchUp`) and the lag-gated offline check in the health service. **Commits:** kafkajs auto-commits resolved offsets every few seconds, so after a crash up to a few seconds of messages are processed again. That's the at-least-once window your handlers must tolerate.

```ts
123 eachBatchAutoResolve: false,
124 eachBatch: async ({ batch, resolveOffset, heartbeat, commitOffsetsIfNecessary, isRunning, isStale }) => {
126   if (!isRunning() || isStale()) return; // rebalance in progress: stop, the new owner continues
130   resolveOffset(String(last));
132   await heartbeat();
133   await commitOffsetsIfNecessary();
```

- **Beginner:** process messages in chunks. After each chunk: mark it done, tell Kafka "I'm still alive", and save progress.
- **Staff:**
  - `eachBatchAutoResolve: false`: offsets are marked done **only after** our handler succeeds. That's at-least-once.
  - **`isStale()`:** if a rebalance moved this partition to another consumer while we were working, stop. Otherwise two consumers process the same messages at once.
  - **`heartbeat()` inside the loop:** a long batch (1,000 rows into Postgres) could take longer than the session timeout, and the group would declare us dead mid-batch. Heartbeating between chunks prevents that.

```ts
83 try { value = JSON.parse(s) as T; } catch { value = s as T; } // raw telemetry may be malformed on purpose
```

- **Beginner:** try to read the message as JSON; if that fails, keep it as text.
- **Staff:** a consumer must **never crash on a bad message** (a poison pill). If parsing threw here, the same message would fail forever and block its partition. The normaliser receives the raw text and sends it to the dead-letter queue with a reason.

```ts
57 if (this.viewGroups.length) await this.admin.deleteGroups(this.viewGroups).catch(...);
```

- **Beginner:** on shutdown, delete the temporary consumer groups this process created.
- **Staff:** in-memory views (registry copy, read model) use a fresh group per process start, so they always re-read the whole topic. Without cleanup, every restart leaves a dead group behind, and dashboards fill up with "lagging" groups nobody owns. This showed up in testing before the cleanup was added.

## kafkajs: an honest note

kafkajs is **no longer actively maintained**. It works (this project ran on Kafka 4.3), but for new production work consider `@confluentinc/kafka-javascript`: librdkafka underneath, a kafkajs-compatible API, and support for newer protocol features such as KIP-848 consumer groups (faster rebalances). Saying this in an interview shows you track the ecosystem.
