#!/usr/bin/env bash
# Failure injection against the running stack (scripts/run-services.sh start).
# Each scenario runs the load generator, breaks something mid-run, and the
# loadgen's --verify step checks Postgres afterwards: every unique event must
# be stored EXACTLY once, whatever we broke.
#   scripts/chaos.sh crash      # kill -9 the normaliser and the sink mid-stream, restart them
#   scripts/chaos.sh db-outage  # stop Postgres for 15 s under load
#   scripts/chaos.sh upstream   # kill query-api: watch the gateway's circuit breaker
set -euo pipefail
cd "$(dirname "$0")/.."
L=.local; PGBIN=${PGBIN:-/usr/lib/postgresql/16/bin}
loadgen() { npx tsx scripts/loadgen.ts --rate "${RATE:-3000}" --seconds "${SECS:-30}" --devices 20000 --dup 0.02 --verify 2>&1 | grep -v '"level"'; }
restart() { rm -f "$L/pids/$1"; scripts/run-services.sh start "$1"; }

case "${1:-}" in
  crash)
    loadgen & LG=$!
    sleep 8;  echo ">>> kill -9 normaliser + telemetry-store (no graceful shutdown, offsets not committed)"
    kill -9 "$(cat $L/pids/normaliser)" "$(cat $L/pids/telemetry-store)"
    sleep 5;  echo ">>> restarting them"; restart normaliser; restart telemetry-store
    wait $LG ;;
  db-outage)
    loadgen & LG=$!
    sleep 8;  echo ">>> stopping Postgres"; runuser -u postgres -- "$PGBIN/pg_ctl" -D "$L/pgdata" stop -m fast >/dev/null
    sleep 15; echo ">>> starting Postgres"; runuser -u postgres -- "$PGBIN/pg_ctl" -D "$L/pgdata" -l "$L/pgdata/server.log" start >/dev/null
    wait $LG ;;
  upstream)
    echo ">>> healthy:"; curl -s -o /dev/null -w "  GET /api/snapshot -> %{http_code} in %{time_total}s\n" localhost:3000/api/snapshot
    kill -9 "$(cat $L/pids/query-api)"; echo ">>> query-api killed"
    for i in $(seq 1 8); do curl -s -o /dev/null -w "  GET /api/snapshot -> %{http_code} in %{time_total}s\n" localhost:3000/api/snapshot; done
    echo ">>> restarting query-api"; restart query-api; sleep 8
    for i in 1 2 3; do curl -s -o /dev/null -w "  GET /api/snapshot -> %{http_code} in %{time_total}s\n" localhost:3000/api/snapshot; sleep 2; done ;;
  *) echo "usage: $0 crash|db-outage|upstream"; exit 1 ;;
esac
