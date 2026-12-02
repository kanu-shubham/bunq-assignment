# 1. Architecture

## The problem

About 50,000 devices (freezers, fridges, HVAC units, energy meters) across 1,800 stores. Each reports every 30 seconds. The business needs to know **within minutes** when a freezer is too warm, **before** a compressor fails, and needs to **send commands** to devices (defrost, reboot), even though store internet connections drop.

## The system

```
 STORES (simulated)                         KAFKA TOPICS                          SERVICES                      STORAGE / UI
 ┌──────────────┐ outbox  ┌────────────┐                                                                 
 │ devices      │───────▶ │ edge       │──▶ telemetry.raw ──▶ normaliser ──▶ telemetry.clean ─┬─▶ telemetry-store ──▶ Postgres (partitioned)
 │ + gateways   │ ◀────── │ (bridge)   │                         │                           ├─▶ health ──▶ device.alerts, device.state
 └──────────────┘ commands└────────────┘                         └──▶ telemetry.dlq          └─▶ predictor (worker threads) ──▶ predictions, work orders
                               ▲   │
                device.commands│   └──▶ device.command.acks ──▶ command-api ──▶ Postgres (commands)
                               │
                          outbox-relay ◀── Postgres outbox table ◀── command-api ◀─┐
                                                                                   │
 Postgres devices table ──(WAL)──▶ Debezium ──▶ device.registry (compacted) ──▶ health, predictor, query-api
                                                                                   │
 Browser ──▶ gateway ──┬──▶ command-api (writes) ─────────────────────────────────┘
                       ├──▶ query-api (reads: read model from topics + history from Postgres, SSE)
                       └──▶ edge (fault injection)
```

## Services

Each service is a module in `src/services/<name>/service.ts`. The same code runs as **one process per service** (production, `scripts/run-services.sh`, `docker-compose.yml`) or **all in one process** (development, `npm start`). See `src/runtime.ts` and `src/main.ts`.

| Service | Reads | Writes | Why it's separate |
|---|---|---|---|
| `edge` | `device.commands` | `telemetry.raw`, `device.command.acks` | Runs in stores in reality; different failure domain |
| `normaliser` | `telemetry.raw` | `telemetry.clean`, `telemetry.dlq` | Stateless, scales with partitions; owns the schema rules |
| `health` | `telemetry.clean`, `device.registry`, `device.state` | `device.alerts`, `device.state` | Stateful stream processing (per-device state machine) |
| `predictor` | `telemetry.clean`, `device.registry` | `maintenance.predictions`, `maintenance.workorders` | CPU-heavy; scales on cores, not I/O |
| `telemetry-store` | `telemetry.clean` | Postgres `telemetry`, `telemetry_1m` | The database sink; its speed is set by the DB, not Kafka |
| `command-api` | HTTP, `device.command.acks` | Postgres `commands`, `outbox`, `devices` | The write side; owns the source of truth |
| `outbox-relay` | Postgres `outbox` | `device.commands` | Turns committed DB rows into events without dual writes |
| `cdc-poller` | Postgres `devices` | `device.registry` | Stand-in for Debezium when it's not running |
| `query-api` | all state topics, Postgres | HTTP, SSE | The read side (CQRS); shaped for screens, cached |
| `gateway` | HTTP | HTTP | One front door: rate limits, timeouts, retries, breakers |

**Why split at all?** Not because microservices are fashionable. Each split above has a reason: a different scaling dimension (CPU vs I/O vs DB), a different failure domain (store hardware vs cloud), or a different owner of truth. A good interview answer names the reason for each boundary, and admits the cost: more moving parts, network calls that can fail, eventual consistency between services.

## The two sources of truth

| Data | Source of truth | How others get it |
|---|---|---|
| Device settings (store, model, thresholds) | Postgres `devices` | CDC (Debezium) → compacted `device.registry` topic |
| Commands | Postgres `commands` | Transactional outbox → `device.commands` topic |
| Telemetry | Kafka `telemetry.raw` (immutable, replayable) | Consumers; Postgres keeps a queryable copy |
| Current device health | Kafka `device.state` (compacted) | Consumers; restored by `health` on restart |

**Rule:** a topic or table has exactly one writer. Everything else is a copy that can be rebuilt.

## Topics

Defined in `src/domain/topics.ts`. Everything is keyed by `deviceId`, so every event for one device lands on one partition, in order.

| Topic | Partitions | Cleanup | Holds |
|---|---|---|---|
| `telemetry.raw` | 24 | delete, 3 days | Exactly what devices sent (replay source) |
| `telemetry.clean` | 24 | delete, 7 days | Validated readings, SI units |
| `telemetry.dlq` | 3 | delete, 14 days | Rejected payloads with the reason |
| `device.registry` | 12 | **compact** | Latest settings per device (from CDC) |
| `device.state` | 24 | **compact** | Latest health per device (doubles as a changelog) |
| `device.alerts` | 12 | delete, 30 days | Breach / offline / resolved events |
| `maintenance.predictions` | 12 | delete, 30 days | Failure risk per device |
| `maintenance.workorders` | 6 | **compact** | Open/closed work order per device |
| `device.commands` | 12 | delete, 7 days | Cloud → device commands (with expiry) |
| `device.command.acks` | 12 | delete, 7 days | Device → cloud confirmations |

## Where to start reading code

1. `src/main.ts`: which services exist and in what order they start
2. `src/runtime.ts`: what every service gets (config, logger, metrics, lifecycle, bus, repos)
3. `src/services/normaliser/normaliser.ts`: the simplest service end to end
4. `src/services/command-api/service.ts`: a full write path (validation, idempotency, outbox)
5. `src/platform/`: the reusable building blocks; each file explains its own "why"
