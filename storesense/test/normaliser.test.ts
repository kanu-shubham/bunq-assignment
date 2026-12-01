import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryBus } from "../src/bus/MemoryBus.js";
import { TOPICS } from "../src/domain/topics.js";
import type { CleanReading } from "../src/domain/types.js";
import { normalise, Normaliser, type DlqRecord } from "../src/pipeline/normaliser.js";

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
  const n = new Normaliser(bus);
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
