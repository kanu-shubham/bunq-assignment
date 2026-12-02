import type { AckStatus, CleanReading, DeviceProfile } from "../../domain/types.js";
import type { CommandRepo, DeviceRepo, DeviceStats, OutboxMessage, OutboxRepo, OutboxRow, Point, Repos, RollupPoint, StoredCommand, TelemetryRepo, UpdateResult, VersionedDevice } from "../types.js";
import { decodeCursor, encodeCursor } from "../types.js";

/** In-memory repositories with the same contracts as Postgres (single process only). */
export function createMemoryRepos(): Repos {
  const outboxWaiters: Array<() => void> = [];
  const wakeOutbox = () => outboxWaiters.splice(0).forEach(w => w());

  const deviceRows = new Map<string, VersionedDevice>();
  const devices: DeviceRepo = {
    async seed(profiles: DeviceProfile[]) {
      for (const p of profiles) if (!deviceRows.has(p.deviceId)) deviceRows.set(p.deviceId, { ...p, version: 1, updatedAt: Date.now() });
    },
    async get(id) { const d = deviceRows.get(id); return d ? { ...d } : null; },
    async list() { return [...deviceRows.values()].map(d => ({ ...d })); },
    async changedSince(since) { return [...deviceRows.values()].filter(d => d.updatedAt > since).map(d => ({ ...d })); },
    async updateMaxTemp(id, maxTempC, expected): Promise<UpdateResult> {
      const d = deviceRows.get(id);
      if (!d) return { ok: false, reason: "not_found" };
      if (expected !== undefined && d.version !== expected) return { ok: false, reason: "version_conflict", current: { ...d } };
      const next = { ...d, maxTempC, version: d.version + 1, updatedAt: Math.max(Date.now(), d.updatedAt + 1) };
      deviceRows.set(id, next);
      return { ok: true, device: { ...next } };
    },
  };

  const cmdRows = new Map<string, StoredCommand>();
  const byKey = new Map<string, { id: string; hash: string }>();
  const outboxRows: Array<OutboxRow & { publishedAt: number | null }> = [];
  let outboxSeq = 0;
  const commands: CommandRepo = {
    async create(cmd, key, hash, msg: OutboxMessage) {
      if (key && byKey.has(key)) {
        const prior = byKey.get(key)!;
        return { created: false, command: { ...cmdRows.get(prior.id)! }, sameRequest: prior.hash === hash };
      }
      cmdRows.set(cmd.commandId, { ...cmd });
      if (key) byKey.set(key, { id: cmd.commandId, hash });
      outboxRows.push({ id: ++outboxSeq, ...msg, publishedAt: null });
      wakeOutbox();
      return { created: true, command: { ...cmd }, sameRequest: true };
    },
    async get(id) { const c = cmdRows.get(id); return c ? { ...c } : null; },
    async listForDevice(deviceId, limit) {
      return [...cmdRows.values()].filter(c => c.deviceId === deviceId).sort((a, b) => b.issuedAt - a.issuedAt).slice(0, limit).map(c => ({ ...c }));
    },
    async markSent(ids) { for (const id of ids) { const c = cmdRows.get(id); if (c?.status === "PENDING") c.status = "SENT"; } },
    async markAcked(id, status: AckStatus, ackAt) {
      const c = cmdRows.get(id);
      if (!c || (c.status !== "PENDING" && c.status !== "SENT")) return null;
      c.status = status; c.ackAt = ackAt;
      return { ...c };
    },
  };

  let claiming = false;
  const outbox: OutboxRepo = {
    async claimAndPublish(limit, publish) {
      if (claiming) return 0; // single process: one claimer at a time stands in for row locks
      claiming = true;
      try {
        const rows = outboxRows.filter(r => r.publishedAt === null).slice(0, limit);
        if (!rows.length) return 0;
        await publish(rows.map(({ publishedAt: _p, ...r }) => r));
        const now = Date.now();
        rows.forEach(r => (r.publishedAt = now));
        return rows.length;
      } finally { claiming = false; }
    },
    waitForWork(maxWaitMs) {
      return new Promise(resolve => {
        const t = setTimeout(resolve, maxWaitMs);
        outboxWaiters.push(() => { clearTimeout(t); resolve(); });
      });
    },
    async purgePublished(olderThanMs) {
      const cutoff = Date.now() - olderThanMs;
      const before = outboxRows.length;
      for (let i = outboxRows.length - 1; i >= 0; i--) if (outboxRows[i]!.publishedAt !== null && outboxRows[i]!.publishedAt! < cutoff) outboxRows.splice(i, 1);
      return before - outboxRows.length;
    },
    async backlog() { return outboxRows.filter(r => r.publishedAt === null).length; },
  };

  // Telemetry: per-device arrays sorted by ts, capped so a long demo can't exhaust memory.
  const MAX_PER_DEVICE = 50_000;
  const series = new Map<string, Array<CleanReading>>();
  const seen = new Set<string>();
  const rollupRows = new Map<string, { deviceId: string; storeId: string; bucket: number; n: number; tempSum: number; tempN: number; tempMin: number | null; tempMax: number | null; powerSum: number; powerN: number; onCount: number }>();
  const telemetry: TelemetryRepo = {
    async insertBatch(readings) {
      let inserted = 0;
      for (const r of readings) {
        const k = `${r.deviceId}|${r.ts}|${r.eventId}`;
        if (seen.has(k)) continue; // idempotent
        seen.add(k);
        inserted++;
        const s = series.get(r.deviceId) ?? [];
        let i = s.length;
        while (i > 0 && s[i - 1]!.ts > r.ts) i--;
        s.splice(i, 0, r);
        if (s.length > MAX_PER_DEVICE) { const old = s.shift()!; seen.delete(`${old.deviceId}|${old.ts}|${old.eventId}`); }
        series.set(r.deviceId, s);
        const bucket = Math.floor(r.ts / 60_000) * 60_000;
        const rk = `${r.deviceId}|${bucket}`;
        const ro = rollupRows.get(rk) ?? { deviceId: r.deviceId, storeId: r.storeId, bucket, n: 0, tempSum: 0, tempN: 0, tempMin: null, tempMax: null, powerSum: 0, powerN: 0, onCount: 0 };
        ro.n++;
        if (r.tempC !== null) { ro.tempSum += r.tempC; ro.tempN++; ro.tempMin = ro.tempMin === null ? r.tempC : Math.min(ro.tempMin, r.tempC); ro.tempMax = ro.tempMax === null ? r.tempC : Math.max(ro.tempMax, r.tempC); }
        if (r.powerW !== null) { ro.powerSum += r.powerW; ro.powerN++; }
        if (r.compressorOn) ro.onCount++;
        rollupRows.set(rk, ro);
      }
      return { inserted };
    },
    async history(deviceId, o) {
      const c = o.cursor ? decodeCursor(o.cursor) : null;
      const s = series.get(deviceId) ?? [];
      const out: CleanReading[] = [];
      for (let i = s.length - 1; i >= 0 && out.length < o.limit; i--) {
        const r = s[i]!;
        if (r.ts >= o.to || r.ts < o.from) continue;
        if (c && (r.ts > c.ts || (r.ts === c.ts && r.eventId >= c.eventId))) continue;
        out.push(r);
      }
      const last = out.at(-1);
      return { points: out.map(toPoint), nextCursor: out.length === o.limit && last ? encodeCursor(last.ts, last.eventId) : null };
    },
    async rollups(deviceId, o) {
      const step = o.bucketMinutes * 60_000;
      const acc = new Map<number, RollupPoint & { tempSum: number; tempN: number; powerSum: number; powerN: number }>();
      for (const r of rollupRows.values()) {
        if (r.deviceId !== deviceId || r.bucket < o.from || r.bucket >= o.to) continue;
        const b = o.from + Math.floor((r.bucket - o.from) / step) * step;
        const a = acc.get(b) ?? { ts: b, avgTempC: null, minTempC: null, maxTempC: null, avgPowerW: null, n: 0, tempSum: 0, tempN: 0, powerSum: 0, powerN: 0 };
        a.n += r.n; a.tempSum += r.tempSum; a.tempN += r.tempN; a.powerSum += r.powerSum; a.powerN += r.powerN;
        if (r.tempMin !== null) a.minTempC = a.minTempC === null ? r.tempMin : Math.min(a.minTempC, r.tempMin);
        if (r.tempMax !== null) a.maxTempC = a.maxTempC === null ? r.tempMax : Math.max(a.maxTempC, r.tempMax);
        acc.set(b, a);
      }
      return [...acc.values()].sort((x, y) => x.ts - y.ts).map(a => ({
        ts: a.ts, n: a.n, minTempC: a.minTempC, maxTempC: a.maxTempC,
        avgTempC: a.tempN ? a.tempSum / a.tempN : null, avgPowerW: a.powerN ? a.powerSum / a.powerN : null,
      }));
    },
    async storeStats(storeId, o) {
      const by = new Map<string, DeviceStats & { tempSum: number; tempN: number; on: number }>();
      for (const r of rollupRows.values()) {
        if (r.storeId !== storeId || r.bucket < o.from || r.bucket >= o.to) continue;
        const a = by.get(r.deviceId) ?? { deviceId: r.deviceId, readings: 0, avgTempC: null, minTempC: null, maxTempC: null, dutyCycle: null, tempSum: 0, tempN: 0, on: 0 };
        a.readings += r.n; a.tempSum += r.tempSum; a.tempN += r.tempN; a.on += r.onCount;
        if (r.tempMin !== null) a.minTempC = a.minTempC === null ? r.tempMin : Math.min(a.minTempC, r.tempMin);
        if (r.tempMax !== null) a.maxTempC = a.maxTempC === null ? r.tempMax : Math.max(a.maxTempC, r.tempMax);
        by.set(r.deviceId, a);
      }
      return [...by.values()].map(({ tempSum, tempN, on, ...a }) => ({ ...a, avgTempC: tempN ? tempSum / tempN : null, dutyCycle: tempN ? on / a.readings : null }))
        .sort((x, y) => x.deviceId.localeCompare(y.deviceId));
    },
    async *exportRows(deviceId, o) {
      const s = (series.get(deviceId) ?? []).filter(r => r.ts >= o.from && r.ts < o.to);
      for (let i = 0; i < s.length; i += o.chunk) yield s.slice(i, i + o.chunk).map(r => ({ ...toPoint(r), eventId: r.eventId }));
    },
    async maintainPartitions() { return { created: [], dropped: [] }; },
    async count() { let n = 0; for (const s of series.values()) n += s.length; return n; },
  };

  return { kind: "memory", devices, commands, outbox, telemetry, close: async () => {} };
}

const toPoint = (r: CleanReading): Point => ({ ts: r.ts, tempC: r.tempC, powerW: r.powerW });
