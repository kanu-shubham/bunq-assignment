import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryBus } from "../../src/platform/bus/MemoryBus.js";
import { TOPICS } from "../../src/domain/topics.js";
import type { CleanReading } from "../../src/domain/types.js";
import { Registry } from "../../src/platform/metrics.js";
import { normalise, Normaliser, type DlqRecord } from "../../src/services/normaliser/normaliser.js";

const base = { eventId: "store-001:1", deviceId: "d1", storeId: "store-001", ts: 1_700_000_000_000 };

test("converts legacy Fahrenheit firmware to Celsius", () => {
  const r = normalise({ ...base, tempF: 5 });
  assert.ok(r.ok);
  assert.equal(r.reading.tempC, -15);
});

test("rejects out-of-range, both-units, and malformed payloads with a reason", () => {
  for (const bad of [{ ...base, tempC: 999 }, { ...base, tempC: 1, tempF: 34 }, { ...base, ts: "x" }, null]) {
    const r = normalise(bad);
    assert.equal(r.ok, false);
    if (!r.ok) assert.ok(r.reason.length > 0);
  }
});

test("routes bad payloads to the DLQ and drops duplicate eventIds", async () => {
  const bus = new MemoryBus();
  await bus.start();
  const clean: CleanReading[] = [], dlq: DlqRecord[] = [];
  await bus.subscribe<CleanReading>(TOPICS.telemetryClean.name, "t-clean", m => { clean.push(m.value!); });
  await bus.subscribe<DlqRecord>(TOPICS.telemetryDlq.name, "t-dlq", m => { dlq.push(m.value!); });
  const n = new Normaliser(bus, new Registry());
  await n.start();

  const good = JSON.stringify({ ...base, tempC: -18 });
  await bus.publish(TOPICS.telemetryRaw.name, [
    { key: "d1", value: good },
    { key: "d1", value: good },              // gateway retry
    { key: "d1", value: "{\"truncated" },     // corrupt frame
  ]);
  await new Promise(r => setTimeout(r, 50));
  await bus.stop();

  assert.equal(clean.length, 1);
  assert.equal(n.duplicates, 1);
  assert.equal(dlq.length, 1);
});

test("a failed publish followed by a retry does not drop the batch as duplicates", async () => {
  const bus = new MemoryBus();
  await bus.start();
  let failNext = true;
  const published: CleanReading[] = [];
  const flaky = Object.create(bus) as MemoryBus;
  flaky.publish = async (topic, msgs) => {
    if (topic === TOPICS.telemetryClean.name && failNext) { failNext = false; throw new Error("broker unavailable"); }
    if (topic === TOPICS.telemetryClean.name) for (const m of [msgs].flat()) published.push(m.value as CleanReading);
  };
  const n = new Normaliser(flaky, new Registry());
  const batch = [1, 2, 3].map(i => ({ topic: TOPICS.telemetryRaw.name, partition: 0, offset: i, key: "d1", timestamp: 0, headers: {}, value: JSON.stringify({ ...base, eventId: `store-001:${i}`, tempC: -18 }) }));
  await assert.rejects(n.handleBatch(batch));   // first attempt: Kafka down
  await n.handleBatch(batch);                    // the bus redelivers the same batch
  assert.equal(published.length, 3);             // nothing lost
  assert.equal(n.duplicates, 0);
  await bus.stop();
});

test("health logic restores in-flight breach state from device.state", async () => {
  const { HealthLogic } = await import("../../src/services/health/healthLogic.js");
  const h = new HealthLogic({ breachForMs: 10_000, offlineAfterMs: 5_000 });
  h.restore({ deviceId: "f1", storeId: "s1", kind: "FREEZER", status: "BREACH", tempC: -10, powerW: 0, maxTempC: -15, lastTs: 5_000, breachSince: 0 }, 0);
  const profile = { deviceId: "f1", storeId: "s1", kind: "FREEZER" as const, model: "", firmware: "", maxTempC: -15 };
  const r = h.onReading({ eventId: "e", deviceId: "f1", storeId: "s1", ts: 12_000, tempC: -9, powerW: 0, compressorOn: true, doorOpen: false }, profile, 1);
  assert.deepEqual(r.alerts, []);                // already alerted before the restart: no duplicate alert
  const ok = h.onReading({ eventId: "e2", deviceId: "f1", storeId: "s1", ts: 13_000, tempC: -18, powerW: 0, compressorOn: true, doorOpen: false }, profile, 2);
  assert.deepEqual(ok.alerts.map(a => a.type), ["TEMP_RESOLVED"]);
});

test("a payload claiming another device's identity goes to the DLQ", async () => {
  const bus = new MemoryBus();
  await bus.start();
  const clean: CleanReading[] = [], dlq: DlqRecord[] = [];
  const spy = Object.create(bus) as MemoryBus;
  spy.publish = async (topic, msgs) => {
    for (const m of [msgs].flat()) (topic === TOPICS.telemetryClean.name ? clean : dlq).push(m.value as never);
  };
  const n = new Normaliser(spy, new Registry());
  // Kafka key (from the authenticated MQTT topic) says d1; the payload claims d2.
  await n.handleBatch([{ topic: TOPICS.telemetryRaw.name, partition: 0, offset: 0, key: "d1", timestamp: 0, headers: {},
    value: JSON.stringify({ ...base, deviceId: "d2", tempC: 25 }) }]);
  assert.equal(clean.length, 0);
  assert.equal(dlq.length, 1);
  assert.match(dlq[0]!.reason, /does not match authenticated sender/);
  await bus.stop();
});
