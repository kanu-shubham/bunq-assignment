/**
 * Load generator: pushes synthetic device readings straight into telemetry.raw
 * at a fixed rate and measures what comes out of telemetry.clean.
 *
 *   npx tsx scripts/loadgen.ts --rate 5000 --seconds 30 --devices 50000 --dup 0.02
 *
 * Reports produced/consumed per second, end-to-end latency percentiles
 * (device timestamp -> clean record consumed), and, with --verify, checks in
 * Postgres that every unique event landed exactly once despite the injected
 * duplicates. Needs BUS=kafka infrastructure (scripts/infra/local.sh start).
 */
import { randomUUID } from "node:crypto";
import { Kafka, logLevel } from "kafkajs";
import pg from "pg";
import { Histogram } from "../src/platform/metrics.js";

const arg = (name: string, d: number) => { const i = process.argv.indexOf(`--${name}`); return i > 0 ? Number(process.argv[i + 1]) : d; };
const RATE = arg("rate", 2_000), SECONDS = arg("seconds", 20), DEVICES = arg("devices", 10_000), DUP = arg("dup", 0.02);
const VERIFY = process.argv.includes("--verify");
const run = randomUUID().slice(0, 6);
const brokers = (process.env.KAFKA_BROKERS ?? "localhost:9092").split(",");

const kafka = new Kafka({ clientId: `loadgen-${run}`, brokers, logLevel: logLevel.WARN });
// Loadgen producer is tuned for throughput (several requests in flight); the services use the safe settings.
const producer = kafka.producer({ allowAutoTopicCreation: false, maxInFlightRequests: 5 });
const consumer = kafka.consumer({ groupId: `view.loadgen.${run}` });
const latency = new Histogram("lg", "", [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30]);
let produced = 0, duplicatesSent = 0, consumed = 0, seq = 0, sendErrors = 0;
const unique = new Set<string>();

await Promise.all([producer.connect(), consumer.connect()]);
await consumer.subscribe({ topic: "telemetry.clean", fromBeginning: false });
consumer.on(consumer.events.CRASH, e => console.log("consumer CRASH", String(e.payload.error), "restart:", e.payload.restart));
consumer.on(consumer.events.GROUP_JOIN, e => console.log("consumer joined group, partitions:", Object.values(e.payload.memberAssignment).flat().length));
await consumer.run({
  partitionsConsumedConcurrently: 8,
  eachBatch: async ({ batch }) => {
    const now = Date.now();
    for (const m of batch.messages) {
      if (!m.value) continue;
      const v = JSON.parse(m.value.toString()) as { eventId: string; ts: number };
      if (!v.eventId.startsWith(`lg:${run}:`)) continue;
      consumed++;
      latency.observe((now - v.ts) / 1000);
    }
  },
});
await new Promise(r => setTimeout(r, 3_000)); // let the consumer join before producing

console.log(`run ${run}: ${RATE}/s for ${SECONDS}s over ${DEVICES} devices, ${DUP * 100}% duplicates`);
const TICK = 20, perTick = RATE * TICK / 1000;
let carry = 0;
const started = Date.now();
const inflight = new Set<Promise<unknown>>();
const timer = setInterval(() => {
  if (Date.now() - started >= SECONDS * 1000) return;
  carry += perTick;
  const n = Math.floor(carry);
  carry -= n;
  const now = Date.now();
  const messages = [];
  for (let i = 0; i < n; i++) {
    const s = ++seq, d = s % DEVICES;
    const body = JSON.stringify({ eventId: `lg:${run}:${s}`, deviceId: `lg-${d}`, storeId: `lg-store-${d % 1000}`, ts: now, tempC: -18 + Math.random() * 2, powerW: 400, compressorOn: Math.random() < 0.4, doorOpen: false });
    messages.push({ key: `lg-${d}`, value: body, timestamp: String(now) });
    unique.add(`lg:${run}:${s}`);
    if (Math.random() < DUP) { messages.push({ key: `lg-${d}`, value: body, timestamp: String(now) }); duplicatesSent++; }
  }
  if (!messages.length) return;
  const p = producer.send({ topic: "telemetry.raw", acks: -1, messages }).then(() => { produced += messages.length; }).catch(() => { sendErrors++; });
  inflight.add(p);
  void p.finally(() => inflight.delete(p));
}, TICK);

let lastP = 0, lastC = 0;
const report = setInterval(() => {
  const p99 = latency.quantile(0.99);
  console.log(`t=${Math.round((Date.now() - started) / 1000)}s produced ${produced - lastP}/s consumed ${consumed - lastC}/s  p50=${ms(latency.quantile(0.5))} p99=${ms(p99)}  in-flight sends=${inflight.size}`);
  lastP = produced; lastC = consumed;
}, 1_000);

await new Promise(r => setTimeout(r, SECONDS * 1000));
clearInterval(timer);
await Promise.all(inflight);
// Drain: wait until everything arrived, or 20 s pass with no progress. (After a crash the
// pipeline can legitimately pause for a consumer-group session timeout before resuming.)
for (let last = consumed, idle = 0; consumed < unique.size && idle < 20; ) {
  await new Promise(r => setTimeout(r, 1_000));
  idle = consumed === last ? idle + 1 : 0;
  last = consumed;
}
clearInterval(report);

console.log("\n=== summary ===");
console.log(`unique events: ${unique.size}, duplicates injected: ${duplicatesSent}, send errors: ${sendErrors}`);
console.log(`clean records consumed: ${consumed} (expected ${unique.size}; the normaliser drops duplicates it remembers)`);
console.log(`end-to-end latency  p50=${ms(latency.quantile(0.5))}  p95=${ms(latency.quantile(0.95))}  p99=${ms(latency.quantile(0.99))}  (device ts -> clean record consumed)`);

if (VERIFY) {
  const db = new pg.Client({ connectionString: process.env.DATABASE_URL ?? "postgres://storesense:storesense@localhost:5432/storesense" });
  await db.connect();
  let rows = 0;
  for (let i = 0; i < 60; i++) {
    rows = Number((await db.query("SELECT count(*) FROM telemetry WHERE device_id LIKE 'lg-%' AND event_id LIKE $1", [`lg:${run}:%`])).rows[0].count);
    if (rows >= unique.size) break;
    await new Promise(r => setTimeout(r, 1_000));
  }
  const roll = Number((await db.query("SELECT coalesce(sum(n),0) AS n FROM telemetry_1m WHERE device_id LIKE 'lg-%' AND bucket >= $1", [new Date(started - 60_000)])).rows[0].n);
  console.log(`postgres rows for this run: ${rows} (expected exactly ${unique.size}) -> ${rows === unique.size ? "EXACTLY ONCE ✓" : "MISMATCH ✗"}`);
  console.log(`rollup count for lg devices since start: ${roll} (includes earlier runs in the same minutes)`);
  await db.end();
}
await consumer.disconnect();
const admin = kafka.admin();
await admin.connect();
await admin.deleteGroups([`view.loadgen.${run}`]).catch(() => {});
await admin.disconnect();
await producer.disconnect();
process.exit(0);

function ms(s: number | null) { return s === null ? "-" : `${Math.round(s * 1000)}ms`; }
