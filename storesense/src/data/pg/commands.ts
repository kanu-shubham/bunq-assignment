import pg from "pg";
import type { Logger } from "../../platform/log.js";
import { withTx, type Pool } from "../../platform/db/pool.js";
import type { CommandRepo, OutboxRepo, OutboxRow, StoredCommand } from "../types.js";

interface CmdRow {
  command_id: string; device_id: string; store_id: string; type: StoredCommand["type"]; value: number | null;
  issued_at: Date; expires_at: Date; status: StoredCommand["status"]; ack_at: Date | null; trace_id: string | null; request_hash: string;
}
const map = (r: CmdRow): StoredCommand => ({
  commandId: r.command_id, deviceId: r.device_id, storeId: r.store_id, type: r.type,
  ...(r.value !== null ? { value: r.value } : {}),
  issuedAt: r.issued_at.getTime(), expiresAt: r.expires_at.getTime(), ttlMs: r.expires_at.getTime() - r.issued_at.getTime(),
  status: r.status, ackAt: r.ack_at?.getTime() ?? null, traceId: r.trace_id,
});

export function pgCommandRepo(pool: Pool): CommandRepo {
  return {
    async create(cmd, key, hash, msg) {
      return withTx(pool, async c => {
        // ON CONFLICT DO NOTHING on the idempotency key: if two retries of the same
        // request race, the second blocks until the first commits, then inserts nothing.
        const ins = await c.query<CmdRow>(
          `INSERT INTO commands (command_id, idempotency_key, request_hash, device_id, store_id, type, value, issued_at, expires_at, status, trace_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
           ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`,
          [cmd.commandId, key, hash, cmd.deviceId, cmd.storeId, cmd.type, cmd.value ?? null, new Date(cmd.issuedAt), new Date(cmd.expiresAt), cmd.status, cmd.traceId],
        );
        if (!ins.rows[0]) {
          const prior = await c.query<CmdRow>("SELECT * FROM commands WHERE idempotency_key = $1", [key]);
          return { created: false, command: map(prior.rows[0]!), sameRequest: prior.rows[0]!.request_hash === hash };
        }
        // Same transaction: the event exists if and only if the command exists.
        await c.query("INSERT INTO outbox (topic, message_key, payload, headers) VALUES ($1, $2, $3, $4)",
          [msg.topic, msg.key, JSON.stringify(msg.payload), JSON.stringify(msg.headers)]);
        return { created: true, command: map(ins.rows[0]), sameRequest: true };
      });
    },
    async get(id) {
      const r = await pool.query<CmdRow>("SELECT * FROM commands WHERE command_id = $1", [id]);
      return r.rows[0] ? map(r.rows[0]) : null;
    },
    async listForDevice(deviceId, limit) {
      return (await pool.query<CmdRow>("SELECT * FROM commands WHERE device_id = $1 ORDER BY issued_at DESC LIMIT $2", [deviceId, limit])).rows.map(map);
    },
    async markSent(ids) {
      if (ids.length) await pool.query("UPDATE commands SET status = 'SENT' WHERE command_id = ANY($1::uuid[]) AND status = 'PENDING'", [ids]);
    },
    async markAcked(id, status, ackAt) {
      // A state machine enforced by the WHERE clause: duplicates and late acks change nothing.
      const r = await pool.query<CmdRow>(
        "UPDATE commands SET status = $2, ack_at = $3 WHERE command_id = $1 AND status IN ('PENDING', 'SENT') RETURNING *",
        [id, status, new Date(ackAt)]);
      return r.rows[0] ? map(r.rows[0]) : null;
    },
  };
}

export function pgOutboxRepo(pool: Pool, url: string, log: Logger): OutboxRepo & { close(): Promise<void> } {
  // LISTEN needs its own long-lived connection (a pooled one would be handed to others).
  let listener: pg.Client | null = null;
  let closed = false;
  const waiters: Array<() => void> = [];
  const wake = () => waiters.splice(0).forEach(w => w());

  async function connectListener() {
    if (closed) return;
    try {
      const c = new pg.Client({ connectionString: url, application_name: "outbox-listener" });
      c.on("notification", wake);
      c.on("error", err => { log.warn("outbox listener lost, reconnecting", { err }); listener = null; setTimeout(connectListener, 1_000); });
      await c.connect();
      await c.query("LISTEN outbox");
      listener = c;
      wake(); // rows may have arrived while we were disconnected
    } catch (err) {
      log.warn("outbox listener connect failed, retrying", { err });
      setTimeout(connectListener, 1_000);
    }
  }
  void connectListener();

  return {
    async claimAndPublish(limit, publish) {
      return withTx(pool, async c => {
        // SKIP LOCKED: rows another relay has locked are skipped instead of waited on,
        // so N relay instances split the backlog with no coordination service.
        const r = await c.query<{ id: string; topic: string; message_key: string; payload: unknown; headers: Record<string, string> }>(
          `SELECT id, topic, message_key, payload, headers FROM outbox
           WHERE published_at IS NULL ORDER BY id LIMIT $1 FOR UPDATE SKIP LOCKED`, [limit]);
        if (!r.rows.length) return 0;
        const rows: OutboxRow[] = r.rows.map(x => ({ id: Number(x.id), topic: x.topic, key: x.message_key, payload: x.payload, headers: x.headers }));
        await publish(rows); // if this throws, the transaction rolls back and the rows stay unpublished
        await c.query("UPDATE outbox SET published_at = now() WHERE id = ANY($1::bigint[])", [rows.map(x => x.id)]);
        return rows.length;
      });
    },
    waitForWork(maxWaitMs) {
      return new Promise(resolve => {
        const t = setTimeout(resolve, maxWaitMs); // polling fallback if a NOTIFY is ever missed
        waiters.push(() => { clearTimeout(t); resolve(); });
      });
    },
    async purgePublished(olderThanMs) {
      const r = await pool.query("DELETE FROM outbox WHERE published_at < now() - make_interval(secs => $1)", [olderThanMs / 1000]);
      return r.rowCount ?? 0;
    },
    async backlog() { return Number((await pool.query("SELECT count(*) FROM outbox WHERE published_at IS NULL")).rows[0].count); },
    async close() { closed = true; wake(); await listener?.end().catch(() => {}); },
  };
}
