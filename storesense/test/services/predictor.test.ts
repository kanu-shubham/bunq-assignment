import assert from "node:assert/strict";
import { test } from "node:test";
import { features, score } from "../../src/services/predictor/predictor.js";

const win = (duty: number, slopePerMin = 0) =>
  Array.from({ length: 60 }, (_, i) => ({ ts: i * 2_000, tempC: -20 + slopePerMin * (i * 2_000 / 60_000), compressorOn: i / 60 < duty }));

test("features: duty cycle and temperature trend", () => {
  const f = features(win(0.5, 1))!;
  assert.equal(f.dutyCycle, 0.5);
  assert.ok(Math.abs(f.tempTrend - 1) < 1e-9);
});

test("risk: healthy is low, a compressor running flat-out and losing ground is high", () => {
  assert.ok(score(features(win(0.45))!) < 0.1);
  assert.ok(score(features(win(0.98, 0.5))!) > 0.9);
});

test("needs enough data", () => assert.equal(features(win(0.5).slice(0, 5)), null));
