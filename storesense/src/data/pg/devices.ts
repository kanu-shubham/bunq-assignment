import type { DeviceProfile } from "../../domain/types.js";
import type { Pool } from "../../platform/db/pool.js";
import type { DeviceRepo, UpdateResult, VersionedDevice } from "../types.js";

interface Row { device_id: string; store_id: string; kind: DeviceProfile["kind"]; model: string; firmware: string; max_temp_c: number | null; version: number; updated_at: Date }
const map = (r: Row): VersionedDevice => ({
  deviceId: r.device_id, storeId: r.store_id, kind: r.kind, model: r.model, firmware: r.firmware,
  maxTempC: r.max_temp_c, version: r.version, updatedAt: r.updated_at.getTime(),
});

export function pgDeviceRepo(pool: Pool): DeviceRepo {
  return {
    async seed(profiles) {
      // unnest() turns N rows into ONE statement with 6 array parameters, instead
      // of N round trips or a giant VALUES list with 6N parameters.
      await pool.query(
        `INSERT INTO devices (device_id, store_id, kind, model, firmware, max_temp_c)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::text[], $6::double precision[])
         ON CONFLICT (device_id) DO NOTHING`,
        [profiles.map(p => p.deviceId), profiles.map(p => p.storeId), profiles.map(p => p.kind), profiles.map(p => p.model), profiles.map(p => p.firmware), profiles.map(p => p.maxTempC)],
      );
    },
    async get(id) {
      const r = await pool.query<Row>("SELECT * FROM devices WHERE device_id = $1", [id]);
      return r.rows[0] ? map(r.rows[0]) : null;
    },
    async list() { return (await pool.query<Row>("SELECT * FROM devices ORDER BY device_id")).rows.map(map); },
    async changedSince(since) {
      return (await pool.query<Row>("SELECT * FROM devices WHERE updated_at > $1 ORDER BY updated_at", [new Date(since)])).rows.map(map);
    },
    async updateMaxTemp(id, maxTempC, expected): Promise<UpdateResult> {
      // Compare-and-set in ONE statement: the WHERE clause is the lock-free check.
      // No SELECT-then-UPDATE race between two concurrent editors.
      const r = await pool.query<Row>(
        `UPDATE devices SET max_temp_c = $2, version = version + 1, updated_at = clock_timestamp()
         WHERE device_id = $1 AND ($3::int IS NULL OR version = $3) RETURNING *`,
        [id, maxTempC, expected ?? null],
      );
      if (r.rows[0]) return { ok: true, device: map(r.rows[0]) };
      const current = await this.get(id);
      return current ? { ok: false, reason: "version_conflict", current } : { ok: false, reason: "not_found" };
    },
  };
}
