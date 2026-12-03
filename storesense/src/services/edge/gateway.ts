import type { AckStatus, Command, CommandAck } from "../../domain/types.js";
import type { SimDevice } from "./devices.js";

/** What the gateway needs from the MQTT->Kafka bridge. Both resolve only once Kafka has the record. */
export interface Uplink {
  telemetry(storeId: string, deviceId: string, payload: string, deviceTs: number): Promise<void>;
  ack(storeId: string, ack: CommandAck, traceparent?: string): Promise<void>;
}

type OutboxRow =
  | { seq: number; kind: "telemetry"; deviceId: string; payload: string; ts: number }
  | { seq: number; kind: "ack"; ack: CommandAck; traceparent?: string };

/**
 * Store gateway. Every reading goes into a local outbox first (SQLite on real
 * hardware), and is deleted only after the uplink confirms. A WAN outage just
 * makes the queue longer; on reconnect it drains oldest-first, so downstream
 * sees late, correctly-timestamped data rather than a gap.
 */
export class StoreGateway {
  private outbox: OutboxRow[] = [];
  private seq = 0;
  private draining = false;
  private inbox: Array<{ cmd: Command; traceparent?: string }> = [];   // commands held by the broker's persistent session while offline
  // Commands arrive at-least-once (the cloud's outbox relay can resend). Remember recent
  // outcomes so a duplicate is re-acked with the original status instead of run twice.
  private handled = new Map<string, AckStatus>();
  wanUp = true;

  constructor(
    readonly storeId: string,
    private devices: SimDevice[],
    private uplink: Uplink,
    private opts: { duplicateRate: number; garbageRate: number },
  ) {}

  get queued() { return this.outbox.length; }

  tick(now: number) {
    for (const d of this.devices) {
      const reading = d.step(now);
      if (!reading) continue;
      const seq = ++this.seq;
      const body = { ...reading, eventId: `${this.storeId}:${seq}` };
      const corrupt = d.sendGarbageNext || Math.random() < this.opts.garbageRate;
      d.sendGarbageNext = false;
      const payload = corrupt ? corruptPayload(body) : JSON.stringify(body);
      this.outbox.push({ seq, kind: "telemetry", deviceId: d.profile.deviceId, payload, ts: now });
    }
    void this.drain();
  }

  setWan(up: boolean) {
    this.wanUp = up;
    if (up) { this.flushInbox(); void this.drain(); }
  }

  /** Called by the bridge when a command for this store comes off Kafka. */
  receiveCommand(cmd: Command, traceparent?: string) {
    this.inbox.push({ cmd, traceparent });
    if (this.wanUp) this.flushInbox();
  }

  private flushInbox() {
    const now = Date.now();
    for (const { cmd, traceparent } of this.inbox.splice(0)) {
      const device = this.devices.find(d => d.profile.deviceId === cmd.deviceId);
      // Expiry is checked at the device: a DEFROST queued during an outage must not fire hours later.
      const status: AckStatus = this.handled.get(cmd.commandId)   // duplicate: same answer, no second run
        ?? (!device ? "REJECTED" : now > cmd.expiresAt ? "EXPIRED" : device.apply(cmd) ? "APPLIED" : "REJECTED");
      this.handled.set(cmd.commandId, status);
      if (this.handled.size > 10_000) this.handled.delete(this.handled.keys().next().value!); // bounded memory
      // The ack carries the command's trace context back, so one trace spans the round trip.
      this.outbox.push({ seq: ++this.seq, kind: "ack", ack: { commandId: cmd.commandId, deviceId: cmd.deviceId, status, ts: now }, traceparent });
    }
    void this.drain();
  }

  private async drain() {
    if (this.draining) return;
    this.draining = true;
    try {
      while (this.wanUp && this.outbox.length > 0) {
        // Send a chunk at once: the bridge batches them into one Kafka request. Sending
        // one row and waiting for each ack would make a 4-hour backlog take ~10 minutes.
        // Rows enter the bridge in order, so per-device order is preserved.
        const chunk = this.outbox.slice(0, 500);
        try {
          await Promise.all(chunk.map(row => this.send(row)));
          // Simulate a crash between "published" and "deleted from outbox": some rows are sent again.
          const dupes = chunk.filter(row => row.kind === "telemetry" && Math.random() < this.opts.duplicateRate);
          if (dupes.length) await Promise.all(dupes.map(row => this.send(row)));
        } catch {
          await new Promise(r => setTimeout(r, 1_000)); // keep the rows, retry later (some may be sent twice: fine)
          continue;
        }
        this.outbox.splice(0, chunk.length);            // delete only after every row in the chunk is acked
      }
    } finally {
      this.draining = false;
    }
  }

  private send(row: OutboxRow) {
    return row.kind === "telemetry"
      ? this.uplink.telemetry(this.storeId, row.deviceId, row.payload, row.ts)
      : this.uplink.ack(this.storeId, row.ack, row.traceparent);
  }
}

function corruptPayload(body: Record<string, unknown>): string {
  const r = Math.random();
  if (r < 0.33) return JSON.stringify(body).slice(0, 20);              // truncated frame
  if (r < 0.66) return JSON.stringify({ ...body, tempC: 999, tempF: undefined }); // sensor fault
  return JSON.stringify({ ...body, ts: "not-a-time" });                // firmware bug
}
