import assert from "node:assert/strict";
import { test } from "node:test";
import { MemoryBus } from "../../src/platform/bus/MemoryBus.js";
import { murmur2, partitionFor } from "../../src/platform/bus/partitioner.js";
import { TOPICS } from "../../src/domain/topics.js";

test("murmur2 matches the Java client's reference vectors (UtilsTest.testMurmur2)", () => {
  const cases: Array<[string, number]> = [
    ["21", -973932308], ["foobar", -790332482], ["a-little-bit-long-string", -985981536],
    ["a-little-bit-longer-string", -1486304829], ["lkjh234lh9fiuh90y23oiuhsafujhadof229phr9h19h89h8", -58897971], ["abc", 479470107],
  ];
  for (const [s, want] of cases) assert.equal(murmur2(Buffer.from(s)), want, s);
  const p = partitionFor("store-001-freezer-01", 24);
  assert.ok(p >= 0 && p < 24);
});

test("per-key order is preserved and a failing handler is retried, not skipped", async () => {
  const bus = new MemoryBus();
  await bus.start();
  const seen: number[] = [];
  let failedOnce = false;
  await bus.subscribe<number>(TOPICS.alerts.name, "t", m => {
    if (m.value === 3 && !failedOnce) { failedOnce = true; throw new Error("transient"); }
    seen.push(m.value!);
  });
  const orig = console.error; console.error = () => {};
  await bus.publish(TOPICS.alerts.name, [1, 2, 3, 4, 5].map(v => ({ key: "dev", value: v })));
  await new Promise(r => setTimeout(r, 700));
  console.error = orig;
  await bus.stop();
  assert.deepEqual(seen, [1, 2, 3, 4, 5]);
});

test("compacted topic replays latest value per key, tombstones remove it", async () => {
  const bus = new MemoryBus();
  await bus.start();
  await bus.publish(TOPICS.registry.name, [
    { key: "a", value: 1 }, { key: "b", value: 1 }, { key: "a", value: 2 }, { key: "b", value: null },
  ]);
  const got: Array<[string, unknown]> = [];
  await bus.subscribe(TOPICS.registry.name, "late-joiner", m => { got.push([m.key, m.value]); }, { fromBeginning: true });
  await bus.stop();
  assert.deepEqual(got, [["a", 2]]);
});

test("lag is reported per consumer group", async () => {
  const bus = new MemoryBus();
  await bus.start();
  await bus.publish(TOPICS.alerts.name, { key: "k", value: 1 });
  const { groups, topics } = await bus.stats();
  assert.equal(groups.length, 0);
  assert.equal(topics.find(t => t.topic === "device.alerts")?.messages, 1);
  await bus.stop();
});
