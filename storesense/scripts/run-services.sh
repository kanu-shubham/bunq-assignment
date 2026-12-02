#!/usr/bin/env bash
# Run every service as its OWN process (like one container each), against real
# Kafka + Postgres. Start the infra first: scripts/infra/local.sh start
# Usage: scripts/run-services.sh start [service...] | stop [service...] | status
#        (CDC=simulated to use the polling CDC instead of Debezium)
set -euo pipefail
cd "$(dirname "$0")/.."
L="$PWD/.local"; mkdir -p "$L/logs" "$L/pids"
export BUS=kafka DATABASE_URL="${DATABASE_URL:-postgres://storesense:storesense@localhost:5432/storesense}" CDC="${CDC:-debezium}" LOG_LEVEL="${LOG_LEVEL:-info}"

# name:ops-port (background services expose /healthz /readyz /metrics on their ops port)
SERVICES="command-api:0 cdc-poller:3010 telemetry-store:3011 normaliser:3012 health:3013 predictor:3014 outbox-relay:3015 query-api:0 edge:0 gateway:0"

start_one() {
  local name=${1%%:*} port=${1##*:}
  [ -f "$L/pids/$name" ] && kill -0 "$(cat "$L/pids/$name")" 2>/dev/null && { echo "  $name already running"; return; }
  SERVICES=$name METRICS_PORT_BASE=$port nohup node --import tsx src/main.ts > "$L/logs/$name.log" 2>&1 < /dev/null &
  echo $! > "$L/pids/$name"
  echo "  started $name (pid $!)"
}

port_of() { for s in $SERVICES; do [ "${s%%:*}" = "$1" ] && { echo "${s##*:}"; return; }; done; echo "unknown service $1" >&2; exit 1; }
cmd=${1:-start}; shift || true

case "$cmd" in
  start)
    if [ $# -gt 0 ]; then for n in "$@"; do start_one "$n:$(port_of "$n")"; done; exit 0; fi
    start_one "command-api:0"                     # migrates the schema and seeds the devices table
    for i in $(seq 1 60); do curl -sf localhost:3002/readyz >/dev/null && break; sleep 0.5; done
    if [ "$CDC" = debezium ]; then
      echo "  registering Debezium connector"; scripts/infra/local.sh connector >/dev/null
    fi
    for s in $SERVICES; do
      n=${s%%:*}
      [ "$n" = command-api ] && continue
      [ "$n" = cdc-poller ] && [ "$CDC" = debezium ] && continue   # Debezium owns device.registry
      start_one "$s"
    done
    echo "dashboard: http://localhost:3000   logs: .local/logs/<service>.log" ;;
  stop)
    # SIGTERM: each service drains and shuts down gracefully (see src/platform/lifecycle.ts)
    targets=("$@"); [ ${#targets[@]} -eq 0 ] && targets=($(ls "$L/pids" 2>/dev/null))
    for n in "${targets[@]}"; do f="$L/pids/$n"; [ -f "$f" ] && kill -TERM "$(cat "$f")" 2>/dev/null || true; rm -f "$f"; done
    echo "stopped ${targets[*]}" ;;
  status)
    for s in $SERVICES; do n=${s%%:*}; p=$(cat "$L/pids/$n" 2>/dev/null || echo); if [ -n "$p" ] && kill -0 "$p" 2>/dev/null; then echo "$n: up (pid $p)"; else echo "$n: down"; fi; done ;;
esac
