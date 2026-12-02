# 5. Distributed systems

The moment two processes communicate over a network, you get partial failure: one side can succeed while the other fails, messages can be duplicated or delayed, and clocks disagree. This chapter shows how StoreSense stays correct anyway, and the chaos tests that prove it.

## Kafka in one paragraph

A topic is an append-only log split into partitions. Reading doesn't delete anything, so many consumer groups read the same data independently and can replay it. Order holds only within a partition, so we key by `deviceId`. A consumer group splits partitions among its members, and each member commits the offset it has processed. Our wrapper is `src/platform/bus/` (a `Bus` interface with an in-memory implementation that keeps the same semantics, and a real `KafkaBus`).

## Delivery semantics

| When you commit the offset | Guarantee | Risk |
|---|---|---|
| before processing | at-most-once | crash → message lost |
| **after processing** | **at-least-once** | crash → processed twice |
| atomically with the output (Kafka transactions) | exactly-once *inside Kafka* | external side effects still need idempotency |

StoreSense uses **at-least-once delivery + idempotent processing = exactly-once effect**:

| Duplicate source | What absorbs it |
|---|---|
| Gateway retried after a crash (same `eventId`) | normaliser dedupe (best effort) and the sink's `ON CONFLICT DO NOTHING` |
| Consumer crashed before committing | same; plus rollups computed only from rows actually inserted |
| Outbox relay published but failed to mark rows | command consumers key on `commandId`; `markAcked` only moves forward |
| Duplicate device ack | `UPDATE ... WHERE status IN ('PENDING','SENT')` |

## Dedupe is best effort; idempotency is the guarantee

**Bug found while building this:** the normaliser's first version added each `eventId` to its "seen" cache **before** the publish to Kafka succeeded. If Kafka failed and the batch was redelivered, every event in it looked like a duplicate and was silently dropped. Fix: remember IDs only **after** the publish succeeds (`src/services/normaliser/normaliser.ts`). There's now a regression test: *a failed publish followed by a retry does not drop the batch*.

**Proof under chaos** (`scripts/chaos.sh crash`, `kill -9` on the normaliser and the sink mid-stream):

```
unique events: 86460, duplicates injected: 1705
clean records consumed: 86463        ← 3 duplicates got through: the dedupe cache died with the process
postgres rows for this run: 86460    ← exactly once: the idempotent sink absorbed them
```

That's the design working as intended: the in-memory dedupe is an optimisation; correctness lives in the idempotent write.

## Transactional outbox

**Problem:** "save the command in the database AND publish it to Kafka" is a dual write. If the process dies between the two steps, the two systems disagree forever.

**Solution** (`src/data/pg/commands.ts`, `src/services/outbox-relay/service.ts`):

1. In **one transaction**: insert the `commands` row and an `outbox` row.
2. The relay claims unpublished rows (`FOR UPDATE SKIP LOCKED`), publishes them, marks them published, and commits.
3. It wakes **instantly** on Postgres `NOTIFY` (a trigger on insert), with a 1 s polling fallback.

Properties:
- An event exists if and only if the command exists.
- At-least-once: if Kafka accepted the batch but the commit failed, rows are re-sent (consumers dedupe on `commandId`).
- N relay instances are safe (`SKIP LOCKED`), but two instances can reorder events for the same key. If per-key order matters, run one relay or shard by key.

**Seen for real:** a command sent while the relay was down (it had crashed, see chapter 2) sat in the outbox. When the relay came back it was published, and the device answered **`EXPIRED`**, because its TTL had passed. Nothing lost, nothing run late.

## CDC with Debezium

**Problem:** device settings live in Postgres; the stream processors need them for every reading.

**Solution:** Debezium reads Postgres's **write-ahead log** through a replication slot and publishes every committed change to the compacted `device.registry` topic. No application code, no dual write, and deletes become **tombstones**.

Config: `scripts/infra/connectors/devices.json`. The key settings:

| Setting | Why |
|---|---|
| `plugin.name: pgoutput`, `publication.name`, `slot.name` | Postgres's built-in logical decoding; the slot remembers how far Debezium has read |
| `snapshot.mode: initial` | First start: snapshot the table, then stream from the snapshot's WAL position (no gap) |
| `ExtractNewRecordState` with `delete.tombstone.handling.mode: tombstone` | Publish just the row (not the before/after envelope); deletes become `null` values |
| `ExtractField$Key` + `RegexRouter` | Key = plain device ID; topic renamed to `device.registry` |
| `heartbeat.interval.ms` | Keeps the slot advancing even when the table is quiet |
| `max_slot_wal_keep_size` (Postgres) | Safety cap: a stalled slot can't fill the database disk |

**Bug found while building this:** the connector task failed with `Unknown field: device_id`. Debezium's **heartbeat records** go through the same transform chain and have no `device_id`. Fix: a `TopicNameMatches` **predicate**, so the transforms apply only to the devices topic. Heartbeats also needed their own topic (`topic.creation.default.*`), because broker auto-creation is off.

**Measured:**
- `PATCH /api/admin/devices/:id` → visible in the query-api read model after **591 ms** (DB commit → WAL → Debezium → Kafka → consumer).
- `INSERT` and `DELETE` run directly in `psql` show up as a new device and a tombstone (404 everywhere). No application code involved.
- After a Postgres restart, Debezium reconnected on its own; CDC worked again (1.2 s).

**The polling alternative** (`src/services/registry/cdcPoller.ts`, `CDC=simulated`) is kept on purpose, because its comments explain why log-based CDC wins: polling `updated_at` misses deletes, can miss rows from transactions that commit late, and costs a query per interval even when nothing changed.

**One writer per CDC topic.** An early design had the command service write threshold changes straight to `device.registry`. With CDC that creates two sources of truth, and the next CDC event silently overwrites the change. Now `SET_MAX_TEMP` updates the **database**, and CDC carries it (`src/services/command-api/service.ts`).

## Bootstrap reference data before the stream

`src/services/registry/registryView.ts` and `waitForCatchUp` in `src/platform/bus/Bus.ts`.

A stream joined against a table (readings joined with device thresholds) is wrong while the table is half-loaded: early readings find no threshold and silently skip the breach check. So the health service:

1. loads the whole registry and **waits until it reaches the topic's end offsets** (what Kafka Streams does for a GlobalKTable)
2. restores per-device state from `device.state`, a compacted topic used as a **changelog**, so a restart doesn't forget a breach in progress
3. only then consumes telemetry
4. only declares devices OFFLINE while its **consumer lag** is small (during a backlog, "no recent reading" means "we're behind", not "device is silent")

Views that must always replay the full topic use **per-process consumer groups** (`rt.viewGroup()`, prefixed `view.`), deleted on clean shutdown so orphans don't pile up.

**Bug this exposed:** after a load test, 20,000 fake devices that weren't in the registry went OFFLINE and produced 23,465 alerts. Because the registry is now guaranteed loaded, "not in the registry" really means "unknown device", so health and predictor ignore them and count them in a metric.

## Rebalances and session timeouts

Measured with `kill -9`: the restarted normaliser took **21 s** to start consuming. The group waited for the dead member's **session timeout** (30 s at the time) before reassigning its partitions. A graceful shutdown leaves the group immediately.

Trade-off, now configurable (`KAFKA_SESSION_TIMEOUT_MS`, default 10 s): a shorter timeout detects crashes faster but causes needless rebalances when a consumer pauses (GC, a slow batch). Modern fixes: cooperative-sticky assignment, static membership (`group.instance.id`), and Kafka 4's new consumer protocol (KIP-848).

## Distributed tracing

`src/platform/context.ts`: W3C `traceparent` on every HTTP hop and Kafka message. The command path carries one trace id across gateway → command-api → outbox row → relay → Kafka → bridge → store gateway → ack → command-api. The trace is even stored in the outbox row's headers, so it survives the asynchronous gap.

## Consistency you should be able to explain

- **Eventual consistency between write and read sides.** After `POST /api/commands`, the read model shows the command a moment later (it comes through Kafka). The UI shows the API's response immediately and lets the stream catch up.
- **Read-your-writes** holds against `command-api` (same database) but not against `query-api`. A real product either reads from the write side right after a write, or waits for the event.
- **Clocks:** breach duration uses **device time** (event time), so late data after an outage is judged correctly; offline detection uses **wall-clock time**, because silence has no event time (`src/services/health/healthLogic.ts`).

## Failure modes, tested

| Scenario | Command | Result |
|---|---|---|
| Consumer crash (`kill -9`) mid-batch | `scripts/chaos.sh crash` | Exactly once in Postgres; pause ≈ session timeout; p99 spiked to 24 s during recovery, then drained |
| Database down 15 s under load | `scripts/chaos.sh db-outage` | Exactly once; sink retried 164 times with jittered backoff; stream unaffected (p99 159 ms) |
| Upstream service dead | `scripts/chaos.sh upstream` | Breaker opens; 503 in 1–2 ms; recovers after restart |
| Store WAN outage | dashboard "Cut WAN" | Gateway outbox buffers; drains oldest-first with original timestamps |
| Command outlives its TTL | dashboard, 15 s TTL during an outage | Device acks `EXPIRED` |
| Rolling restart of one service | `kill -TERM` one pid, start it again | Others unaffected; view rebuilt from Kafka in ~6 s |
