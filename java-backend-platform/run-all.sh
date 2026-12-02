#!/usr/bin/env bash
# Starts every service as its own process (like separate containers), prefixing output.
# Ctrl+C sends SIGTERM to all of them, which triggers each service's graceful shutdown.
# Build first: mvn -q install -DskipTests
set -u
cd "$(dirname "$0")"
pids=()
start() {
  local name=$1 jar=$2
  java ${JAVA_OPTS:-} -jar "$jar" 2>&1 | sed -u "s/^/[$name] /" &
  pids+=($!)
}
start ledger   ledger-service/target/ledger-service-1.0.0.jar
sleep 4   # the ledger runs the migrations; let it go first
start relay    outbox-relay/target/outbox-relay-1.0.0.jar
start notifier notifier-service/target/notifier-service-1.0.0.jar
start risk     risk-service/target/risk-service-1.0.0.jar
start gateway  gateway-service/target/gateway-service-1.0.0.jar
trap 'pkill -TERM -f "java .*-jar .*-1.0.0.jar"; wait' INT TERM
wait
