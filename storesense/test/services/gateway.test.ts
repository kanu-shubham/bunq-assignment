import assert from "node:assert/strict";
import { test } from "node:test";
import type { CommandAck } from "../../src/domain/types.js";
import { buildFleet } from "../../src/services/edge/devices.js";
import { StoreGateway, type Uplink } from "../../src/services/edge/gateway.js";

function setup() {
  const devices = buildFleet(1, 4);
  const sent: Array<{ deviceId: string; ts: number }> = [], acks: CommandAck[] = [];
  const uplink: Uplink = {
    telemetry: async (_s, deviceId, _p, ts) => { sent.push({ deviceId, ts }); },
    ack: async (_s, a) => { acks.push(a); },
  };
  const gw = new StoreGateway("store-001", devices, uplink, { duplicateRate: 0, garbageRate: 0 });
  return { gw, devices, sent, acks };
}
const flush = () => new Promise(r => setTimeout(r, 10));

test("WAN outage buffers in the outbox, reconnect drains oldest-first with original timestamps", async () => {
  const { gw, sent } = setup();
  gw.setWan(false);
  gw.tick(1_000); gw.tick(2_000); gw.tick(3_000);
  await flush();
  assert.equal(sent.length, 0);
  assert.equal(gw.queued, 12);
  gw.setWan(true);
  await flush();
  assert.equal(gw.queued, 0);
  assert.deepEqual(sent.map(s => s.ts), [1_000, 1_000, 1_000, 1_000, 2_000, 2_000, 2_000, 2_000, 3_000, 3_000, 3_000, 3_000]);
});

test("commands that outlive their TTL during an outage are acked EXPIRED, not applied", async () => {
  const { gw, devices, acks } = setup();
  const deviceId = devices[0]!.profile.deviceId;
  gw.setWan(false);
  gw.receiveCommand({ commandId: "c1", deviceId, storeId: "store-001", type: "DEFROST", ttlMs: 1_000, issuedAt: 0, expiresAt: Date.now() - 1 });
  gw.receiveCommand({ commandId: "c2", deviceId, storeId: "store-001", type: "DEFROST", ttlMs: 60_000, issuedAt: 0, expiresAt: Date.now() + 60_000 });
  await flush();
  assert.equal(acks.length, 0);
  gw.setWan(true);
  await flush();
  assert.deepEqual(acks.map(a => [a.commandId, a.status]), [["c1", "EXPIRED"], ["c2", "APPLIED"]]);
});
