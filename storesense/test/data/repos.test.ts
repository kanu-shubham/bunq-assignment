import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, describe, test } from "node:test";
import { createRepos, type Repos, type StoredCommand } from "../../src/data/index.js";
import type { CleanReading, DeviceProfile } from "../../src/domain/types.js";
import { createLogger } from "../../src/platform/log.js";
import { Registry } from "../../src/platform/metrics.js";

/**
 * One contract, two implementations. Postgres runs only when TEST_DATABASE_URL
 * points at a disposable database (scripts/infra/local.sh creates one).
 */
const targets: Array<[string, string | undefined]> = [["memory", undefined]];
if (process.env.TEST_DATABASE_URL) targets.push(["postgres", process.env.TEST_DATABASE_URL]);

const log = createLogger({ test: true });
const uid = () => randomUUID().slice(0, 8);
const profile = (id: string): DeviceProfile => ({ deviceId: id, storeId: "s1", kind: "FREEZER", model: "CF", firmware: "3", maxTempC: -15 });
const reading = (deviceId: string, ts: number, tempC: number, eventId = `e-${deviceId}-${ts}`): CleanReading =>
  ({ eventId, deviceId, storeId: "s1", ts, tempC, powerW: 100, compressorOn: true, doorOpen: false });

for (const [name, url] of targets) {
  describe(`repositories: ${name}`, async () => {
    const repos: Repos = await createRepos({ DATABASE_URL: url }, "test", log, new Registry());
    after(() => repos.close());
    if (url) await repos.telemetry.maintainPartitions(7);

    test("optimistic concurrency: the second writer with a stale version gets a conflict", async () => {
      const id = `dev-${uid()}`;
      await repos.devices.seed([profile(id)]);
      await repos.devices.seed([{ ...profile(id), maxTempC: 99 }]); // seeding is idempotent, doesn't overwrite
      const d = (await repos.devices.get(id))!;
      assert.equal(d.maxTempC, -15);
      const [a, b] = await Promise.all([repos.devices.updateMaxTemp(id, -14, d.version), repos.devices.updateMaxTemp(id, -13, d.version)]);
      assert.equal([a, b].filter(r => r.ok).length, 1);
      const loser = [a, b].find(r => !r.ok)!;
      assert.ok(!loser.ok && loser.reason === "version_conflict");
      assert.equal((await repos.devices.get(id))!.version, d.version + 1);
      const missing = await repos.devices.updateMaxTemp("nope", 1);
      assert.ok(!missing.ok && missing.reason === "not_found");
    });

    test("commands: idempotency key returns the original, outbox written atomically", async () => {
      const id = `dev-${uid()}`;
      await repos.devices.seed([profile(id)]);
      const now = Date.now();
      const mk = (): StoredCommand => ({ commandId: randomUUID(), deviceId: id, storeId: "s1", type: "DEFROST", ttlMs: 60_000, issuedAt: now, expiresAt: now + 60_000, status: "PENDING", ackAt: null, traceId: null });
      const key = `key-${uid()}`;
      const before = await repos.outbox.backlog();
      const results = await Promise.all([1, 2, 3].map(() => {
        const c = mk();
        return repos.commands.create(c, key, "h1", { topic: "device.commands", key: id, payload: c, headers: {} });
      }));
      assert.equal(results.filter(r => r.created).length, 1);                 // exactly one, even when racing
      assert.equal(new Set(results.map(r => r.command.commandId)).size, 1);   // everyone sees the same command
      assert.equal(await repos.outbox.backlog(), before + 1);                 // one event, not three
      const mismatch = await repos.commands.create(mk(), key, "h2", { topic: "device.commands", key: id, payload: {}, headers: {} });
      assert.equal(mismatch.sameRequest, false);

      const cmdId = results[0]!.command.commandId;
      assert.equal((await repos.commands.markAcked(cmdId, "APPLIED", now))?.status, "APPLIED");
      assert.equal(await repos.commands.markAcked(cmdId, "EXPIRED", now), null); // terminal: duplicate ack ignored
    });

    test("outbox: concurrent relays never publish the same row twice; failed publish is retried", async () => {
      // drain anything left from earlier tests
      while (await repos.outbox.claimAndPublish(500, async () => {})) { /* empty */ }
      const id = `dev-${uid()}`;
      await repos.devices.seed([profile(id)]);
      for (let i = 0; i < 40; i++) {
        const c: StoredCommand = { commandId: randomUUID(), deviceId: id, storeId: "s1", type: "REBOOT", ttlMs: 1000, issuedAt: Date.now(), expiresAt: Date.now() + 1000, status: "PENDING", ackAt: null, traceId: null };
        await repos.commands.create(c, null, "h", { topic: "device.commands", key: id, payload: { n: i }, headers: {} });
      }
      await assert.rejects(repos.outbox.claimAndPublish(10, async () => { throw new Error("kafka down"); }));
      const published: number[] = [];
      const relay = async () => { while (await repos.outbox.claimAndPublish(7, async rows => { await new Promise(r => setTimeout(r, 5)); published.push(...rows.map(r => r.id)); })) { /* loop */ } };
      await Promise.all([relay(), relay(), relay()]);
      assert.equal(published.length, 40);
      assert.equal(new Set(published).size, 40); // no duplicates across "instances"
    });

    test("telemetry: redelivered batches are ignored and never double-count rollups", async () => {
      const id = `dev-${uid()}`;
      const t0 = Math.floor(Date.now() / 60_000) * 60_000 - 120_000;
      const batch = [reading(id, t0, -20), reading(id, t0 + 2_000, -18), reading(id, t0 + 61_000, -10)];
      assert.equal((await repos.telemetry.insertBatch(batch)).inserted, 3);
      assert.equal((await repos.telemetry.insertBatch(batch)).inserted, 0);          // redelivery
      assert.equal((await repos.telemetry.insertBatch([...batch, reading(id, t0 + 4_000, -19)])).inserted, 1);
      const roll = await repos.telemetry.rollups(id, { from: t0, to: t0 + 180_000, bucketMinutes: 1 });
      assert.deepEqual(roll.map(r => r.n), [3, 1]);                                 // not [6, 2]
      assert.equal(roll[0]!.minTempC, -20);
      assert.ok(Math.abs(roll[0]!.avgTempC! - -19) < 1e-6);
      const stats = await repos.telemetry.storeStats("s1", { from: t0, to: t0 + 180_000 });
      assert.equal(stats.find(s => s.deviceId === id)?.readings, 4);
    });

    test("telemetry: keyset pagination walks every row exactly once, newest first", async () => {
      const id = `dev-${uid()}`;
      const t0 = Date.now() - 600_000;
      await repos.telemetry.insertBatch(Array.from({ length: 25 }, (_, i) => reading(id, t0 + i * 1000, i)));
      const seen: number[] = [];
      let cursor: string | undefined;
      do {
        const page = await repos.telemetry.history(id, { from: t0, to: t0 + 60_000, limit: 10, cursor });
        seen.push(...page.points.map(p => p.tempC!));
        cursor = page.nextCursor ?? undefined;
      } while (cursor);
      assert.deepEqual(seen, Array.from({ length: 25 }, (_, i) => 24 - i));
    });

    test("telemetry: export streams in chunks", async () => {
      const id = `dev-${uid()}`;
      const t0 = Date.now() - 300_000;
      await repos.telemetry.insertBatch(Array.from({ length: 23 }, (_, i) => reading(id, t0 + i * 1000, i)));
      const sizes: number[] = [];
      for await (const chunk of repos.telemetry.exportRows(id, { from: t0, to: t0 + 60_000, chunk: 10 })) sizes.push(chunk.length);
      assert.deepEqual(sizes, [10, 10, 3]);
    });
  });
}
