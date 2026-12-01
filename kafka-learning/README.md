# Kafka in Java: from zero to production patterns

Twelve small, runnable programs. Each one teaches **one** idea, builds on the one before,
and ends with an exercise and a typical interview question (see the comment at the top of each file).
When you finish, the full project in [`../kafka-money-transfer`](../kafka-money-transfer) puts it all together.

| Level | File | You learn | After it you can say |
|---|---|---|---|
| 0 | `L00_CreateTopics` | Topics, partitions, replication, the Admin client | "I size partitions for peak throughput." |
| 1 | `L01_HelloProducer` | Producer, serializers, `send()` is asynchronous, flush/close | "send() only buffers; close() flushes." |
| 2 | `L02_HelloConsumer` | Consumer groups, poll loop, offsets, clean shutdown with `wakeup()` | "Reading doesn't delete; each group has its own offset." |
| 3 | `L03_KeysAndPartitions` | Key → partition formula, ordering per partition, hot partitions | "Order is per partition, so I key by account." |
| 4 | `L04_ManualCommit` | Manual commit, at-most-once vs at-least-once | "I commit after processing, and make processing idempotent." |
| 5 | `L05_JsonMessages` | Sending Java objects as JSON, schema evolution | "Backward-compatible changes, enforced by a schema registry." |
| 6 | `L06_ReliableProducer` | `acks=all`, idempotence, callbacks, batching, compression | "No loss, no duplicate retries, and I check every send." |
| 7 | `L07_DeadLetterTopic` | Poison pills, dead-letter topic, headers | "One bad message never blocks a partition." |
| 8 | `L08_RebalanceAware` | Rebalance listener, per-partition commits, static membership, cooperative assignor | "I commit on revoke and avoid rebalance storms." |
| 9 | `L09_ExactlyOnce` | Transactions: consume → transform → produce exactly once | "Exactly-once inside Kafka; idempotency outside it." |
| 10 | `L10_StreamsBalances` | Kafka Streams, KStream vs KTable, repartitioning, state stores | "A running balance per account in 10 lines." |
| 11 | `L11_StreamsFraudWindow` | Time windows, event time, real-time fraud detection | "Alert on >3 payments per minute, per account." |

Shared classes: `Payment` (the event), `Json` (serializer/deserializer/Serde), `PaymentHandler` (Level 7 logic).

## Run

Tests need no Kafka (they use `MockProducer` and `TopologyTestDriver`):

```bash
mvn test
```

Start a broker and create the topics:

```bash
docker compose up -d
mvn -q compile exec:java -Dexec.mainClass=com.example.learn.L00_CreateTopics
```

Then run the levels in order, for example:

```bash
mvn -q compile exec:java -Dexec.mainClass=com.example.learn.L01_HelloProducer
```

Consumers (Levels 2, 4, 8) and Streams apps (10, 11) run until you press Ctrl+C. Run them in one terminal and a producer level in another.

## Things that will surprise you (and are worth knowing)

These all happened while testing this course against a real broker:

- **"My consumer prints nothing."** The group already committed those offsets in an earlier run, so there is nothing new to read. Send new messages, or use a new `group.id`.
- **"My new consumer waits ~45 seconds before reading."** The previous consumer was killed without `close()`. The broker waits `session.timeout.ms` (45 s by default) before giving its partitions away. Always close consumers (Levels 2 and 8 show how).
- **"My Streams app died."** Level 7 writes a deliberately broken message to `payments`. Kafka Streams' default is to stop on a message it can't deserialize. Levels 10 and 11 set `LogAndContinueExceptionHandler` to log and skip it: Level 7's lesson, in Streams.
- **"The topic has more offsets than messages."** Transactions (Level 9) write commit markers that take up offsets but are never delivered to consumers.

## A suggested 2-week plan

- **Days 1-3:** Levels 0-4. Do every exercise. Explain offsets and consumer groups out loud.
- **Days 4-6:** Levels 5-8. Break things on purpose: kill consumers, send bad data, stop the broker during L06.
- **Days 7-9:** Level 9, then read `../kafka-money-transfer` end to end and run its tests.
- **Days 10-12:** Levels 10-11. Do the exercises (payment counts; amount-based fraud with a hopping window).
- **Days 13-14:** Explain the money-transfer design and its scaling options without notes.
