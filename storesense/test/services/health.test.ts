import assert from "node:assert/strict";
import { test } from "node:test";
import type { CleanReading, DeviceProfile } from "../../src/domain/types.js";
import { HealthLogic } from "../../src/services/health/healthLogic.js";

const profile: DeviceProfile = { deviceId: "f1", storeId: "s1", kind: "FREEZER", model: "CF", firmware: "3", maxTempC: -15 };
const reading = (ts: number, tempC: number): CleanReading =>
  ({ eventId: `e${ts}`, deviceId: "f1", storeId: "s1", ts, tempC, powerW: 0, compressorOn: true, doorOpen: false });
const cfg = { breachForMs: 10_000, offlineAfterMs: 5_000 };

test("alerts once per breach episode, only after the breach window, then resolves", () => {
  const h = new HealthLogic(cfg);
  const types = (ts: number, t: number) => h.onReading(reading(ts, t), profile, ts).alerts.map(a => a.type);
  assert.deepEqual(types(0, -18), []);
  assert.deepEqual(types(1_000, -12), []);            // breach starts
  assert.deepEqual(types(6_000, -11), []);            // 5 s in: not yet
  assert.deepEqual(types(11_000, -10), ["TEMP_BREACH"]);
  assert.deepEqual(types(15_000, -9), []);            // no repeat
  assert.deepEqual(types(16_000, -19), ["TEMP_RESOLVED"]);
});

test("a short spike that recovers never alerts", () => {
  const h = new HealthLogic(cfg);
  for (const [ts, t] of [[0, -12], [5_000, -12], [8_000, -18]] as const)
    assert.deepEqual(h.onReading(reading(ts, t), profile, ts).alerts, []);
});

test("breach is measured in event time, so late data after an outage still alerts", () => {
  const h = new HealthLogic(cfg);
  const wall = 1_000_000; // all arrive at once on reconnect
  const out = [0, 4_000, 8_000, 12_000].flatMap(ts => h.onReading(reading(ts, -10), profile, wall).alerts.map(a => a.type));
  assert.deepEqual(out, ["TEMP_BREACH"]);
});

test("out-of-order readings don't move state backwards", () => {
  const h = new HealthLogic(cfg);
  h.onReading(reading(10_000, -18), profile, 0);
  assert.equal(h.onReading(reading(5_000, -5), profile, 0).state, null);
});

test("silent devices go OFFLINE on wall-clock time and come BACK_ONLINE", () => {
  const h = new HealthLogic(cfg);
  h.onReading(reading(0, -18), profile, 0);
  assert.equal(h.checkSilent(4_000, () => profile).length, 0);
  const off = h.checkSilent(6_000, () => profile);
  assert.equal(off[0]?.alerts[0]?.type, "OFFLINE");
  assert.equal(off[0]?.state?.status, "OFFLINE");
  assert.equal(h.checkSilent(9_000, () => profile).length, 0); // once
  assert.deepEqual(h.onReading(reading(9_000, -18), profile, 9_000).alerts.map(a => a.type), ["BACK_ONLINE"]);
});

test("reprocessing the same readings yields the same alert ids (downstream can dedupe)", () => {
  const run = () => {
    const h = new HealthLogic(cfg);
    return [0, 1_000, 11_000].flatMap(ts => h.onReading(reading(ts, -10), profile, ts).alerts.map(a => a.alertId));
  };
  assert.deepEqual(run(), run());
  assert.equal(run().length, 1);
});

test("a late reading that brings a device back online also publishes the new state", () => {
  const h = new HealthLogic(cfg);
  h.onReading(reading(10_000, -18), profile, 0);
  h.checkSilent(20_000, () => profile);                      // goes OFFLINE
  const r = h.onReading(reading(5_000, -18), profile, 21_000); // older than lastTs
  assert.deepEqual(r.alerts.map(a => a.type), ["BACK_ONLINE"]);
  assert.equal(r.state?.status, "OK");
});
