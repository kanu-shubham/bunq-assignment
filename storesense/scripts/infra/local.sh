#!/usr/bin/env bash
# Run the full infrastructure locally WITHOUT Docker:
#   Postgres (wal_level=logical) + Kafka 4 (KRaft) + Kafka Connect with Debezium.
# Usage: scripts/infra/local.sh setup|start|stop|status|reset|connector
# Requires: Postgres 16 binaries, Java 17+, curl. Data lives in ./.local (git-ignored).
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT="$PWD"; L="$ROOT/.local"
KAFKA_VER=4.3.2; DBZ_VER=3.7.1.Final
KAFKA="$L/kafka_2.13-$KAFKA_VER"; PGBIN="${PGBIN:-/usr/lib/postgresql/16/bin}"; PGDATA="$L/pgdata"
export KAFKA_HEAP_OPTS="-Xms256m -Xmx768m" LOG_DIR="$L/logs"
mkdir -p "$L/downloads" "$L/logs"

as_pg() { if [ "$(id -u)" = 0 ]; then runuser -u postgres -- "$@"; else "$@"; fi; }
wait_for() { local what=$1 cmd=$2 n=0; until eval "$cmd" >/dev/null 2>&1; do n=$((n+1)); [ $n -gt 90 ] && { echo "timed out waiting for $what"; exit 1; }; sleep 1; done; echo "  $what is up"; }

setup() {
  cd "$L/downloads"
  [ -f "kafka_2.13-$KAFKA_VER.tgz" ] || curl -sSfLO "https://archive.apache.org/dist/kafka/$KAFKA_VER/kafka_2.13-$KAFKA_VER.tgz"
  [ -f "debezium-connector-postgres-$DBZ_VER-plugin.tar.gz" ] || curl -sSfLO "https://repo1.maven.org/maven2/io/debezium/debezium-connector-postgres/$DBZ_VER/debezium-connector-postgres-$DBZ_VER-plugin.tar.gz"
  cd "$L"
  [ -d "$KAFKA" ] || tar xzf "downloads/kafka_2.13-$KAFKA_VER.tgz"
  mkdir -p plugins && [ -d plugins/debezium-connector-postgres ] || tar xzf "downloads/debezium-connector-postgres-$DBZ_VER-plugin.tar.gz" -C plugins

  if [ ! -f "$PGDATA/PG_VERSION" ]; then
    echo "initialising postgres"
    mkdir -p "$PGDATA" && chown -R postgres "$PGDATA" 2>/dev/null || true; chmod 700 "$PGDATA"
    as_pg "$PGBIN/initdb" -D "$PGDATA" -U postgres --auth=trust >/dev/null
    cat >> "$PGDATA/postgresql.conf" <<CONF
listen_addresses = 'localhost'
port = 5432
unix_socket_directories = ''      # TCP only
wal_level = logical              # row-level changes in the WAL: required for CDC
max_replication_slots = 4
max_wal_senders = 4
max_slot_wal_keep_size = 2GB     # safety cap: a stalled CDC slot can't fill the disk
shared_buffers = 256MB
CONF
    echo "host replication debezium 127.0.0.1/32 trust" >> "$PGDATA/pg_hba.conf"
  fi

  if [ ! -f "$L/kafka-data/meta.properties" ]; then
    echo "formatting kafka (KRaft)"
    sed -e "s#^log.dirs=.*#log.dirs=$L/kafka-data#" "$KAFKA/config/server.properties" > "$L/server.properties"
    cat >> "$L/server.properties" <<CONF
offsets.topic.replication.factor=1
transaction.state.log.replication.factor=1
transaction.state.log.min.isr=1
group.initial.rebalance.delay.ms=0
auto.create.topics.enable=false
CONF
    "$KAFKA/bin/kafka-storage.sh" format --standalone -t "$("$KAFKA/bin/kafka-storage.sh" random-uuid)" -c "$L/server.properties" >/dev/null
  fi

  cat > "$L/connect.properties" <<CONF
bootstrap.servers=localhost:9092
group.id=storesense-connect
key.converter=org.apache.kafka.connect.json.JsonConverter
value.converter=org.apache.kafka.connect.json.JsonConverter
offset.storage.topic=connect-offsets
config.storage.topic=connect-configs
status.storage.topic=connect-status
offset.storage.replication.factor=1
config.storage.replication.factor=1
status.storage.replication.factor=1
plugin.path=$L/plugins
listeners=http://localhost:8083
CONF
  echo "setup done"
}

start() {
  [ -d "$KAFKA" ] || setup
  if ! as_pg "$PGBIN/pg_ctl" -D "$PGDATA" status >/dev/null 2>&1; then
    as_pg "$PGBIN/pg_ctl" -D "$PGDATA" -l "$PGDATA/server.log" start >/dev/null
  fi
  wait_for postgres "$PGBIN/pg_isready -h localhost -p 5432 -U postgres"
  psql -h localhost -U postgres -tAc "SELECT 1 FROM pg_roles WHERE rolname='storesense'" | grep -q 1 || psql -h localhost -U postgres -q <<SQL
CREATE ROLE storesense LOGIN PASSWORD 'storesense';
CREATE DATABASE storesense OWNER storesense;
CREATE ROLE debezium LOGIN REPLICATION PASSWORD 'debezium';
SQL
  psql -h localhost -U postgres -d storesense -qc "GRANT USAGE ON SCHEMA public TO debezium; ALTER DEFAULT PRIVILEGES FOR ROLE storesense IN SCHEMA public GRANT SELECT ON TABLES TO debezium;"

  if ! pgrep -f "kafka.Kafka $L/server.properties" >/dev/null; then
    nohup "$KAFKA/bin/kafka-server-start.sh" "$L/server.properties" > "$L/logs/kafka.out" 2>&1 < /dev/null &
  fi
  wait_for kafka "$KAFKA/bin/kafka-broker-api-versions.sh --bootstrap-server localhost:9092"

  if ! pgrep -f "ConnectDistributed $L/connect.properties" >/dev/null; then
    nohup "$KAFKA/bin/connect-distributed.sh" "$L/connect.properties" > "$L/logs/connect.out" 2>&1 < /dev/null &
  fi
  wait_for kafka-connect "curl -sf localhost:8083/connector-plugins"
  echo "infra up: postgres=localhost:5432 kafka=localhost:9092 connect=localhost:8083"
  echo "DATABASE_URL=postgres://storesense:storesense@localhost:5432/storesense"
}

# Register (or update) the Debezium connector. Idempotent: PUT /connectors/<name>/config.
connector() {
  sed "s/__PGHOST__/${PGHOST_FOR_CONNECT:-localhost}/" scripts/infra/connectors/devices.json > "$L/devices-connector.json"
  curl -sf -X PUT -H 'content-type: application/json' --data @"$L/devices-connector.json" localhost:8083/connectors/storesense-devices/config >/dev/null
  sleep 3
  curl -s localhost:8083/connectors/storesense-devices/status; echo
}

stop() {
  pkill -f "ConnectDistributed $L/connect.properties" 2>/dev/null || true
  "$KAFKA/bin/kafka-server-stop.sh" >/dev/null 2>&1 || true
  as_pg "$PGBIN/pg_ctl" -D "$PGDATA" stop -m fast >/dev/null 2>&1 || true
  echo "stopped"
}

status() {
  as_pg "$PGBIN/pg_ctl" -D "$PGDATA" status >/dev/null 2>&1 && echo "postgres: up" || echo "postgres: down"
  pgrep -f "kafka.Kafka $L/server.properties" >/dev/null && echo "kafka: up" || echo "kafka: down"
  curl -sf localhost:8083/ >/dev/null && echo "connect: up" || echo "connect: down"
  curl -s localhost:8083/connectors/storesense-devices/status 2>/dev/null; echo
}

reset() { stop; rm -rf "$PGDATA" "$L/kafka-data" "$L/logs"; echo "data wiped (downloads kept)"; }

"${1:-start}"
