import type { AckStatus, CleanReading, Command, DeviceProfile } from "../domain/types.js";

/**
 * Repository interfaces. Services depend on these, never on SQL, so the same
 * service code runs on in-memory repositories (zero infrastructure, tests) or
 * on Postgres (production). Each method's contract says what must be atomic.
 */
export interface VersionedDevice extends DeviceProfile { version: number; updatedAt: number }

export type UpdateResult =
  | { ok: true; device: VersionedDevice }
  | { ok: false; reason: "not_found" }
  | { ok: false; reason: "version_conflict"; current: VersionedDevice };

export interface DeviceRepo {
  /** Insert devices that don't exist yet (startup seeding; idempotent). */
  seed(profiles: DeviceProfile[]): Promise<void>;
  get(id: string): Promise<VersionedDevice | null>;
  list(): Promise<VersionedDevice[]>;
  /** Devices changed after `since` (ms), for the polling CDC mode. */
  changedSince(since: number): Promise<VersionedDevice[]>;
  /**
   * Optimistic concurrency: only applies if the stored version still equals
   * expectedVersion (when given). Two admins editing at once: the second gets
   * a conflict instead of silently overwriting the first.
   */
  updateMaxTemp(id: string, maxTempC: number, expectedVersion?: number): Promise<UpdateResult>;
}

export type CommandStatus = "PENDING" | "SENT" | AckStatus;
export interface StoredCommand extends Command { status: CommandStatus; ackAt: number | null; traceId: string | null }

export interface OutboxMessage { topic: string; key: string; payload: unknown; headers: Record<string, string> }
export interface OutboxRow extends OutboxMessage { id: number }

export interface CommandRepo {
  /**
   * Atomically: insert the command AND its outbox message (one transaction).
   * If idempotencyKey was used before, nothing is inserted and the original
   * command is returned with created=false.
   */
  create(cmd: StoredCommand, idempotencyKey: string | null, requestHash: string, outbox: OutboxMessage): Promise<{ created: boolean; command: StoredCommand; sameRequest: boolean }>;
  get(id: string): Promise<StoredCommand | null>;
  listForDevice(deviceId: string, limit: number): Promise<StoredCommand[]>;
  markSent(ids: string[]): Promise<void>;
  /** Terminal status; only moves forward from PENDING/SENT, so duplicate acks are no-ops. */
  markAcked(id: string, status: AckStatus, ackAt: number): Promise<StoredCommand | null>;
}

export interface OutboxRepo {
  /**
   * Claim up to `limit` unpublished rows, call publish(rows), then mark them
   * published, all in one transaction. Rows claimed by another relay instance
   * are skipped (FOR UPDATE SKIP LOCKED), so N relays can run safely.
   * If publish throws, nothing is marked and the rows are retried later.
   */
  claimAndPublish(limit: number, publish: (rows: OutboxRow[]) => Promise<void>): Promise<number>;
  /** Resolves when new rows may be available (or after maxWaitMs). */
  waitForWork(maxWaitMs: number): Promise<void>;
  purgePublished(olderThanMs: number): Promise<number>;
  backlog(): Promise<number>;
}

export interface Point { ts: number; tempC: number | null; powerW: number | null }
export interface RollupPoint { ts: number; avgTempC: number | null; minTempC: number | null; maxTempC: number | null; avgPowerW: number | null; n: number }
export interface DeviceStats { deviceId: string; readings: number; avgTempC: number | null; minTempC: number | null; maxTempC: number | null; dutyCycle: number | null }

export interface TelemetryRepo {
  /**
   * Idempotent batch insert. Duplicates (same device/ts/eventId) are ignored,
   * and 1-minute rollups are updated ONLY from rows actually inserted, in the
   * same atomic statement, so redelivery can never double-count.
   */
  insertBatch(readings: CleanReading[]): Promise<{ inserted: number }>;
  /** Keyset-paginated raw history, newest first. */
  history(deviceId: string, o: { from: number; to: number; limit: number; cursor?: string }): Promise<{ points: Point[]; nextCursor: string | null }>;
  rollups(deviceId: string, o: { from: number; to: number; bucketMinutes: number }): Promise<RollupPoint[]>;
  storeStats(storeId: string, o: { from: number; to: number }): Promise<DeviceStats[]>;
  /** Stream rows in chunks without loading them all into memory. */
  exportRows(deviceId: string, o: { from: number; to: number; chunk: number }): AsyncIterable<Array<Point & { eventId: string }>>;
  maintainPartitions(retentionDays: number): Promise<{ created: string[]; dropped: string[]; failed?: string[] }>;
  count(): Promise<number>;
}

export interface Repos {
  kind: "memory" | "postgres";
  devices: DeviceRepo;
  commands: CommandRepo;
  outbox: OutboxRepo;
  telemetry: TelemetryRepo;
  close(): Promise<void>;
}

export const encodeCursor = (ts: number, eventId: string) => Buffer.from(`${ts}|${eventId}`).toString("base64url");
export function decodeCursor(c: string): { ts: number; eventId: string } | null {
  const [ts, eventId] = Buffer.from(c, "base64url").toString().split("|");
  return ts && eventId && Number.isFinite(Number(ts)) ? { ts: Number(ts), eventId } : null;
}
