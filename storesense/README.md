# StoreSense: retail IoT platform, end to end in Node.js

A working version of the **Retail IoT case study**: about 100 simulated refrigeration, HVAC and energy devices across 12 stores. Their readings flow through a Kafka-style event pipeline (validate, dedupe, health alerts, predictive maintenance, remote commands) into a live operations dashboard.

Everything is TypeScript on Node.js. It runs with **zero infrastructure** (an in-process bus that keeps Kafka's semantics), or against **real Kafka** with one env var.

```bash
cd storesense
npm install
npm start          # http://localhost:3000
```

```bash
npm test           # 17 tests: normaliser, health state machine, predictor, bus semantics, gateway outbox
npm run typecheck
```

Real Kafka (KRaft single broker + Kafka UI on :8080):

```bash
npm run kafka:up
npm run start:kafka
```

## Architecture

```
 EDGE (per store)                     DELIVERY BOUNDARY                 STREAM PROCESSING                       READ SIDE
┌──────────────┐  outbox   ┌────────┐  ack only after   ┌──────────────┐                ┌─────────────────┐
│ devices (sim)│──────────▶│gateway │──────────────────▶│telemetry.raw │──▶ normaliser ─┬▶│ telemetry.clean │─┬─▶ health processor ─▶ device.alerts / device.state
└──────────────┘  (buffers │outbox  │  Kafka has it     └──────────────┘   zod, °F→°C,  │ └─────────────────┘ ├─▶ predictor ─▶ maintenance.predictions ─▶ workorders
       ▲          when WAN └────────┘  (bridge)                            dedupe       └▶ telemetry.dlq      └─▶ read model ─▶ REST + SSE ─▶ dashboard
       │          is down)      ▲
       └── commands (TTL) ◀─────┴──── bridge ◀── device.commands ◀── command service ◀── POST /api/commands
                                                 device.command.acks ──▶ command service (SET_MAX_TEMP → device.registry)
```

| Piece | File | What it shows |
|---|---|---|
| Bus interface | `src/bus/Bus.ts` | Services depend on a small Kafka-shaped interface, never on a client library |
| In-memory bus | `src/bus/MemoryBus.ts` | Partitions by murmur2 key hash (same as the Java client, tested against its reference vectors), per-partition order, consumer groups, commit-after-handler, retry-not-skip, compaction view, lag |
| Kafka bus | `src/bus/KafkaBus.ts` | kafkajs, idempotent producer, `acks=all`, topic creation with partitions/retention/compaction, lag via admin offsets |
| Device simulator | `src/edge/devices.ts` | Thermostat model; fault modes DEGRADING / FAILED / DEAD; legacy firmware reporting °F |
| Store gateway | `src/edge/gateway.ts` | Local outbox; deletes a row only after the uplink confirms; WAN outage leads to buffering then oldest-first drain; commands checked against expiry *at the device* |
| MQTT→Kafka bridge | `src/edge/bridge.ts` | Forwards raw bytes untouched with device time as record timestamp; routes commands to gateways |
| Normaliser | `src/pipeline/normaliser.ts` | zod validation as business rules, °F→°C, DLQ with reason, best-effort LRU dedupe on `eventId` |
| Health processor | `src/pipeline/healthProcessor.ts` | Per-device state store. Breach measured in **event time** (late data still alerts correctly), offline in **wall-clock time** (a punctuator). Once-per-episode alerts with explicit resolve; startup grace against false OFFLINE storms |
| Predictor | `src/pipeline/predictor.ts` | Rolling compressor duty cycle + temperature trend → risk; work order after N high windows, one per device (idempotent) |
| Command service | `src/pipeline/commandService.ts` | API → `device.commands`; on APPLIED ack of `SET_MAX_TEMP`, updates `device.registry` so the health processor picks up the new threshold |
| Read model | `src/api/readModel.ts` | CQRS read side built only from topics; store-level correlation (all devices silent → `STORE_OFFLINE`, not 8 device problems) |
| API | `src/api/server.ts` | `node:http`, SSE stream for the dashboard, REST for detail/commands/chaos, zod-validated bodies |
| Dashboard | `public/` | Vanilla JS, no build step: KPI tiles, store grid, alert feed, device table, device drawer with temperature chart, commands and fault injection, pipeline view (topics, rates, consumer lag, DLQ) |

## Things to try in the dashboard

The demo runs at accelerated time (a reading every 2 s, a 20 s breach window, 10 s offline timeout; production values are 30 s / 10 min / 5 min, see `src/config.ts`).

1. **Wait about 60 s.** `store-007-fridge-03` has its compressor fail at 25 s. It crosses its 6 °C max, raises a **Temperature breach** after the breach window, its failure risk climbs and a **work order** opens.
2. **Click it, then Reboot.** The command goes API → `device.commands` → bridge → gateway → device, the ack comes back APPLIED, and the temperature recovers. You then get a **Resolved** alert.
3. **Cut WAN** on any store. Its devices go OFFLINE and the store is flagged *Store offline*, while the gateway's queue count grows. **Restore WAN**: the outbox drains, devices come back online, and the late readings slot into the chart at their original timestamps.
4. **Cut WAN, send a Defrost with a 15 s TTL, wait 20 s, restore.** The command is acked **EXPIRED** rather than run late.
5. **Degrade compressor** on a freezer. Watch the compressor duty cycle and risk rise well before the temperature breaches. That early warning is the point of predictive maintenance.
6. **Send bad payload**, then look at the dead-letter queue in the Pipeline panel. The *duplicates dropped* counter shows gateway retries being removed by `eventId`.

## Delivery guarantees, in one paragraph

At-least-once end to end: the gateway outbox deletes only after the bridge confirms, and the bridge confirms only after Kafka accepted the write (idempotent producer, `acks=all`). Every consumer awaits its output before its input offset is committed. Exactly-once *effect* is finished downstream: the normaliser drops duplicate `eventId`s, device state is last-write-wins, work orders are keyed per device. The dedupe cache is best-effort (it empties on rebalance). That is acceptable for monitoring. If billing-grade dedupe were needed, it would move to a windowed state store.

## What production would change

- **Edge:** real MQTT 5 (EMQX/HiveMQ) with `customHandleAcks` holding PUBACK until Kafka confirms, a SQLite outbox on the gateway, and device certificates terminating at the broker.
- **Schemas:** Avro/Protobuf with a schema registry (`FULL_TRANSITIVE`) instead of JSON.
- **State:** the health processor's state store would be Kafka Streams (RocksDB + changelog topic) so it survives restarts and rebalances. The predictor's features would be Flink SQL HOP windows with a Python model, as in the case study. Both keep the same topic contracts as here.
- **Registry:** Debezium CDC from the asset database, not the simulator publishing profiles.
- **Ops:** replication factor 3, tiered storage on `telemetry.clean`, lag-based alerting, and correlation of store-wide OFFLINE alerts into one alert via a gateway heartbeat.
