# 7. Operations

## Health checks

| Endpoint | Meaning | Used by |
|---|---|---|
| `/healthz` | "The process is alive." Always 200 unless wedged | Liveness probe → restart the container |
| `/readyz` | "Send me traffic." 503 until bootstrapped, and while shutting down | Readiness probe → load balancer membership |
| `/metrics` | Prometheus text format | Scraper |

Readiness checks are registered by services, e.g. health and predictor aren't ready until the registry is loaded; query-api isn't ready until its read model is (`lifecycle.addReadinessCheck`). Background services expose these on their ops port (3010+); HTTP services on their main port.

## Key metrics

| Metric | Alert when |
|---|---|
| `http_server_request_duration_seconds` (histogram) | p99 above SLO for 5 min |
| `nodejs_eventloop_delay_p99_seconds` | > 100 ms: something is blocking the loop |
| `nodejs_eventloop_utilization` | near 1.0: the process is CPU-saturated |
| Kafka consumer lag (pipeline panel, or `kafka-consumer-groups.sh --describe`) | growing for 10 min: consumers can't keep up |
| `outbox_backlog` | growing: relay down or Kafka unreachable |
| `telemetry_store_rows_total{result="duplicate"}` | sudden jump: redelivery storm (crash loop?) |
| `normaliser_records_total{result="dlq"}` | jump: a bad firmware rollout |
| `gateway_breaker_open` | 1: an upstream is failing |
| `gateway_rejected_total{reason}` | `overloaded` rising: add capacity |
| `db_pool_connections{state="waiting"}` | > 0 sustained: pool or query problem |
| `health_unknown_device_readings_total` | > 0: devices sending before they're registered |
| Postgres `pg_replication_slots` lag | growing: Debezium is down; the WAL will grow until the cap |

`docker compose --profile observability up` adds Prometheus (`scripts/infra/prometheus.yml`).

## Logs

One JSON object per line, with `service`, `component` and `traceId` (`src/platform/log.ts`). `LOG_FORMAT=pretty` for humans, `LOG_LEVEL=debug` for more detail. In production you'd ship them to Loki or Elasticsearch and click from a trace id to every line of that request.

## Deploys

- Each service is a separate container from one image (`Dockerfile`, `SERVICES` env var).
- `SIGTERM` → graceful shutdown (chapter 2). `stop_grace_period: 30s` in compose.
- **Rolling restart tested:** restarting query-api alone, the other services carried on; it rebuilt its view from Kafka and was serving again ~6 s after `SIGTERM`.
- **Schema changes:** migrations run at startup under an advisory lock. Keep them backward compatible (expand → migrate → contract) so old and new versions can run side by side during a rollout.
- **Topic and event changes:** add fields, never rename or remove them in place; consumers must ignore unknown fields. With Avro or Protobuf, enforce it with a schema registry.

## Scaling guide

| Service | How to scale | Limit |
|---|---|---|
| normaliser, telemetry-store | More instances (same group) | Partition count (24) |
| gateway, query-api, command-api | More instances behind a load balancer | Rate limits are per instance (use Redis for global) |
| outbox-relay | More instances (`SKIP LOCKED`) | Per-key order across instances (see chapter 5) |
| health, predictor | **One instance** (in-memory state) | Move to Kafka Streams/Flink, or make state partition-owned |
| Postgres | Vertical, then replicas/sharding | See chapter 6 |

## Runbooks

**Consumer lag growing.** Check the slow stage in the pipeline panel. If it's the sink, check `telemetry_store_batch_seconds` and Postgres (locks, I/O). Scale the stage up to the partition count. Lag is safe: Kafka holds it within retention.

**Outbox backlog growing.** Is outbox-relay running and connected to Kafka? Check its log for "outbox relay failed". Rows are safe in Postgres and will be published when it recovers.

**Debezium task FAILED.** `curl localhost:8083/connectors/storesense-devices/status` shows the stack trace. Fix the config and `PUT` it again (`scripts/infra/local.sh connector`). Watch replication slot lag meanwhile: the WAL is retained until the slot catches up (capped by `max_slot_wal_keep_size`).

**Store offline.** The gateway outbox buffers readings. When the WAN returns, expect a burst (lag rises, then drains). Commands queued with short TTLs will be acked `EXPIRED`.

## Known limitations (be upfront about these)

- **No authentication or authorization.** Production needs OIDC/JWT at the gateway, per-store authorisation on commands, mTLS between services, Kafka SASL/ACLs, and device certificates at the MQTT broker.
- **health and predictor run as one instance each** (see the scaling guide).
- **In-memory mode is single-process only.** Split services need Postgres and Kafka.
- **JSON on the wire.** Production would use Avro or Protobuf with a schema registry.
- **kafkajs is unmaintained.** For new work, consider `@confluentinc/kafka-javascript`.
- **The Docker Compose file wasn't run in the environment this was built in** (no Docker daemon). The same topology was run and tested with native processes (`scripts/infra/local.sh` + `scripts/run-services.sh`), and the compiled build (`node dist/main.js`) was checked.
- **No Kubernetes manifests** (the probes, graceful shutdown and stateless services are ready for them).
