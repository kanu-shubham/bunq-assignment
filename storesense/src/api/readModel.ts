import type { Bus } from "../bus/Bus.js";
import { TOPICS } from "../domain/topics.js";
import type { Alert, CleanReading, Command, CommandAck, DeviceProfile, DeviceState, Prediction, WorkOrder } from "../domain/types.js";
import type { DlqRecord } from "../pipeline/normaliser.js";

const HISTORY = 180;   // points per device (~6 min at demo speed)
const MAX_ALERTS = 200;

type Point = { ts: number; tempC: number | null; powerW: number | null };
export type StoreStatus = "OK" | "WARNING" | "CRITICAL" | "STORE_OFFLINE";

/**
 * The dashboard's materialised view, built purely by consuming topics (CQRS read side).
 * It could be thrown away and rebuilt by replaying from the beginning.
 */
export class ReadModel {
  profiles = new Map<string, DeviceProfile>();
  states = new Map<string, DeviceState>();
  predictions = new Map<string, Prediction>();
  workOrders = new Map<string, WorkOrder>();
  history = new Map<string, Point[]>();
  alerts: Alert[] = [];
  activeAlerts = new Map<string, Alert>(); // deviceId -> currently open BREACH/OFFLINE
  commands = new Map<string, Command & { status: "SENT" | CommandAck["status"]; ackTs?: number }>();
  dlq: DlqRecord[] = [];
  dlqCount = 0;

  constructor(private bus: Bus) {}

  async start() {
    const g = "dashboard";
    const opts = { fromBeginning: true };
    await this.bus.subscribe<DeviceProfile>(TOPICS.registry.name, `${g}-registry`, m => { if (m.value) this.profiles.set(m.key, m.value); }, opts);
    await this.bus.subscribe<DeviceState>(TOPICS.state.name, `${g}-state`, m => { if (m.value) this.states.set(m.key, m.value); }, opts);
    await this.bus.subscribe<Prediction>(TOPICS.predictions.name, `${g}-predictions`, m => { if (m.value) this.predictions.set(m.key, m.value); }, opts);
    await this.bus.subscribe<WorkOrder>(TOPICS.workOrders.name, `${g}-workorders`, m => { if (m.value) this.workOrders.set(m.key, m.value); }, opts);
    await this.bus.subscribe<Alert>(TOPICS.alerts.name, `${g}-alerts`, m => { if (m.value) this.onAlert(m.value); }, opts);
    await this.bus.subscribe<CleanReading>(TOPICS.telemetryClean.name, `${g}-history`, m => { if (m.value) this.onReading(m.value); }, opts);
    await this.bus.subscribe<DlqRecord>(TOPICS.telemetryDlq.name, `${g}-dlq`, m => {
      if (!m.value) return;
      this.dlqCount++;
      this.dlq.unshift(m.value);
      if (this.dlq.length > 50) this.dlq.pop();
    }, opts);
    await this.bus.subscribe<Command>(TOPICS.commands.name, `${g}-commands`, m => { if (m.value) this.commands.set(m.value.commandId, { ...m.value, status: "SENT" }); }, opts);
    await this.bus.subscribe<CommandAck>(TOPICS.commandAcks.name, `${g}-acks`, m => {
      const c = m.value && this.commands.get(m.value.commandId);
      if (c && m.value) { c.status = m.value.status; c.ackTs = m.value.ts; }
    }, opts);
  }

  private onAlert(a: Alert) {
    this.alerts.unshift(a);
    if (this.alerts.length > MAX_ALERTS) this.alerts.pop();
    const open = this.activeAlerts.get(a.deviceId);
    if (a.type === "TEMP_BREACH") this.activeAlerts.set(a.deviceId, a);
    else if (a.type === "OFFLINE" && open?.type !== "TEMP_BREACH") this.activeAlerts.set(a.deviceId, a);
    else if (a.type === "TEMP_RESOLVED" && open?.type === "TEMP_BREACH") this.activeAlerts.delete(a.deviceId);
    else if (a.type === "BACK_ONLINE" && open?.type === "OFFLINE") this.activeAlerts.delete(a.deviceId);
  }

  private onReading(r: CleanReading) {
    const h = this.history.get(r.deviceId) ?? [];
    // late readings (store reconnect) slot into place by event time
    const p = { ts: r.ts, tempC: r.tempC, powerW: r.powerW };
    if (h.length && h[h.length - 1]!.ts > r.ts) {
      const i = h.findIndex(x => x.ts > r.ts);
      h.splice(i, 0, p);
    } else h.push(p);
    if (h.length > HISTORY) h.shift();
    this.history.set(r.deviceId, h);
  }

  stores() {
    const byStore = new Map<string, { storeId: string; devices: number; online: number; breach: number; offline: number; atRisk: number }>();
    for (const p of this.profiles.values()) {
      const s = byStore.get(p.storeId) ?? { storeId: p.storeId, devices: 0, online: 0, breach: 0, offline: 0, atRisk: 0 };
      const st = this.states.get(p.deviceId);
      s.devices++;
      if (st?.status === "OFFLINE") s.offline++; else if (st) s.online++;
      if (st?.status === "BREACH") s.breach++;
      if ((this.predictions.get(p.deviceId)?.risk ?? 0) >= 0.7) s.atRisk++;
      byStore.set(p.storeId, s);
    }
    return [...byStore.values()].sort((a, b) => a.storeId.localeCompare(b.storeId)).map(s => ({
      ...s,
      // Correlation: every device silent at once is a store/WAN problem, not 8 device problems.
      status: (s.devices > 0 && s.offline === s.devices ? "STORE_OFFLINE" : s.breach > 0 ? "CRITICAL" : s.offline > 0 || s.atRisk > 0 ? "WARNING" : "OK") as StoreStatus,
    }));
  }

  devices() {
    return [...this.profiles.values()].map(p => {
      const s = this.states.get(p.deviceId);
      const pr = this.predictions.get(p.deviceId);
      return {
        deviceId: p.deviceId, storeId: p.storeId, kind: p.kind, firmware: p.firmware,
        status: s?.status ?? "UNKNOWN", tempC: s?.tempC ?? null, powerW: s?.powerW ?? null,
        maxTempC: p.maxTempC, lastTs: s?.lastTs ?? null, risk: pr?.risk ?? null,
        workOrder: this.workOrders.get(p.deviceId)?.status === "OPEN" ? this.workOrders.get(p.deviceId)!.workOrderId : null,
      };
    });
  }

  device(id: string) {
    const profile = this.profiles.get(id);
    if (!profile) return null;
    return {
      profile,
      state: this.states.get(id) ?? null,
      prediction: this.predictions.get(id) ?? null,
      workOrder: this.workOrders.get(id) ?? null,
      history: this.history.get(id) ?? [],
      alerts: this.alerts.filter(a => a.deviceId === id).slice(0, 20),
      commands: [...this.commands.values()].filter(c => c.deviceId === id).sort((a, b) => b.issuedAt - a.issuedAt).slice(0, 10),
    };
  }
}
