import { randomUUID } from "node:crypto";
import type { Bus } from "../bus/Bus.js";
import type { Config } from "../config.js";
import { TOPICS } from "../domain/topics.js";
import type { Alert, AlertType, CleanReading, DeviceProfile, DeviceState } from "../domain/types.js";
import { RegistryView } from "./registry.js";

export interface DeviceHealth {
  deviceId: string;
  storeId: string;
  lastTs: number;           // event time of the newest reading
  lastSeenWallMs: number;   // wall-clock time we last heard from it
  breachStart: number | null;
  alerted: boolean;
  offline: boolean;
  last: CleanReading | null;
}

export type Emit = { alerts: Alert[]; state: DeviceState | null };

/**
 * The stateful core, as pure functions over a state store so tests can drive
 * time explicitly. Rules:
 *  - TEMP_BREACH once the device has been above its max for breachForMs of *event time*
 *    (late data after an outage still measures the episode correctly); once per episode.
 *  - TEMP_RESOLVED when it comes back under, only if we alerted.
 *  - OFFLINE when silent for offlineAfterMs of *wall-clock* time (absence has no event time).
 */
export class HealthLogic {
  readonly store = new Map<string, DeviceHealth>();
  constructor(private cfg: Pick<Config, "breachForMs" | "offlineAfterMs">) {}

  onReading(r: CleanReading, profile: DeviceProfile | undefined, wallNow: number): Emit {
    const alerts: Alert[] = [];
    let h = this.store.get(r.deviceId);
    if (!h) {
      h = { deviceId: r.deviceId, storeId: r.storeId, lastTs: 0, lastSeenWallMs: wallNow, breachStart: null, alerted: false, offline: false, last: null };
      this.store.set(r.deviceId, h);
    }

    if (h.offline) {
      h.offline = false;
      alerts.push(alert(h, "BACK_ONLINE", r.ts, "Reporting again"));
    }
    h.lastSeenWallMs = wallNow;

    // Out-of-order reading (older than what we have): keep for history, don't drive state.
    if (r.ts < h.lastTs) return { alerts, state: null };

    const max = profile?.maxTempC ?? null;
    const breach = max !== null && r.tempC !== null && r.tempC > max;
    if (breach && h.breachStart === null) h.breachStart = r.ts;
    if (breach && !h.alerted && h.breachStart !== null && r.ts - h.breachStart >= this.cfg.breachForMs) {
      alerts.push(alert(h, "TEMP_BREACH", r.ts, `${r.tempC?.toFixed(1)} °C above max ${max} °C for ${Math.round((r.ts - h.breachStart) / 1000)} s`));
      h.alerted = true;
    }
    if (!breach && h.breachStart !== null) {
      if (h.alerted) alerts.push(alert(h, "TEMP_RESOLVED", r.ts, `Back to ${r.tempC?.toFixed(1)} °C`));
      h.breachStart = null;
      h.alerted = false;
    }

    h.lastTs = r.ts;
    h.last = r;
    return { alerts, state: toState(h, profile) };
  }

  /** The punctuator: scan for devices that went silent. */
  checkSilent(wallNow: number, profiles: (id: string) => DeviceProfile | undefined): Emit[] {
    const out: Emit[] = [];
    for (const h of this.store.values()) {
      if (!h.offline && wallNow - h.lastSeenWallMs > this.cfg.offlineAfterMs) {
        h.offline = true;
        out.push({
          alerts: [alert(h, "OFFLINE", wallNow, `No data for ${Math.round((wallNow - h.lastSeenWallMs) / 1000)} s`)],
          state: toState(h, profiles(h.deviceId)),
        });
      }
    }
    return out;
  }
}

function alert(h: DeviceHealth, type: AlertType, ts: number, detail: string): Alert {
  return { alertId: randomUUID(), deviceId: h.deviceId, storeId: h.storeId, type, ts, detail };
}

function toState(h: DeviceHealth, p: DeviceProfile | undefined): DeviceState {
  return {
    deviceId: h.deviceId, storeId: h.storeId, kind: p?.kind ?? "METER",
    status: h.offline ? "OFFLINE" : h.alerted ? "BREACH" : "OK",
    tempC: h.last?.tempC ?? null, powerW: h.last?.powerW ?? null,
    maxTempC: p?.maxTempC ?? null, lastTs: h.lastTs, breachSince: h.breachStart,
  };
}

/** Wires HealthLogic to the bus: telemetry.clean (+ registry) -> device.alerts, device.state. */
export class HealthProcessor {
  readonly logic: HealthLogic;
  private registry: RegistryView;
  private timer?: NodeJS.Timeout;
  private startedAt = Date.now();

  constructor(private bus: Bus, private cfg: Config) {
    this.logic = new HealthLogic(cfg);
    this.registry = new RegistryView(bus, "health-registry");
  }

  async start() {
    await this.registry.start();
    await this.bus.subscribe<CleanReading>(TOPICS.telemetryClean.name, "health", async m => {
      if (m.value) await this.emit(this.logic.onReading(m.value, this.registry.get(m.key), Date.now()));
    });
    this.startedAt = Date.now();
    this.timer = setInterval(() => void this.punctuate(), this.cfg.offlineCheckEveryMs);
  }

  stop() { clearInterval(this.timer); }

  private async punctuate() {
    // Startup guard: don't declare the fleet OFFLINE while we're still catching up on a backlog.
    if (Date.now() - this.startedAt < this.cfg.startupGraceMs) return;
    for (const e of this.logic.checkSilent(Date.now(), id => this.registry.get(id))) await this.emit(e);
  }

  private async emit(e: Emit) {
    if (e.alerts.length) await this.bus.publish(TOPICS.alerts.name, e.alerts.map(a => ({ key: a.deviceId, value: a, timestamp: a.ts })));
    if (e.state) await this.bus.publish(TOPICS.state.name, { key: e.state.deviceId, value: e.state });
  }
}
