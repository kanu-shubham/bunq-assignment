import type { Alert, AlertType, CleanReading, DeviceProfile, DeviceState } from "../../domain/types.js";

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
  constructor(private cfg: { breachForMs: number; offlineAfterMs: number }) {}

  /**
   * Rebuild the state store from the last published device.state records (a
   * compacted topic acting as the changelog). Without this, a restart forgets
   * that a freezer was mid-breach and either re-alerts or never alerts.
   */
  restore(s: DeviceState, wallNow: number) {
    this.store.set(s.deviceId, {
      deviceId: s.deviceId, storeId: s.storeId, lastTs: s.lastTs, lastSeenWallMs: wallNow,
      breachStart: s.breachSince, alerted: s.status === "BREACH", offline: s.status === "OFFLINE",
      last: s.lastTs ? { eventId: "", deviceId: s.deviceId, storeId: s.storeId, ts: s.lastTs, tempC: s.tempC, powerW: s.powerW, compressorOn: null, doorOpen: null } : null,
    });
  }

  onReading(r: CleanReading, profile: DeviceProfile | undefined, wallNow: number): Emit {
    const alerts: Alert[] = [];
    let h = this.store.get(r.deviceId);
    if (!h) {
      h = { deviceId: r.deviceId, storeId: r.storeId, lastTs: 0, lastSeenWallMs: wallNow, breachStart: null, alerted: false, offline: false, last: null };
      this.store.set(r.deviceId, h);
    }

    const wasOffline = h.offline;
    if (h.offline) {
      h.offline = false;
      alerts.push(alert(h, "BACK_ONLINE", r.ts, "Reporting again"));
    }
    h.lastSeenWallMs = wallNow;

    // Out-of-order reading (older than what we have): keep for history, don't drive the
    // breach logic. But if it brought the device back online, publish that state change,
    // or device.state would still say OFFLINE next to a BACK_ONLINE alert.
    if (r.ts < h.lastTs) return { alerts, state: wasOffline ? toState(h, profile) : null };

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

/**
 * Deterministic alert id: the same reading processed twice (Kafka redelivery after a
 * crash) produces the SAME id, so a pager or ticketing system downstream can drop the
 * duplicate. A random id would page the on-call engineer twice for one breach.
 */
function alert(h: DeviceHealth, type: AlertType, ts: number, detail: string): Alert {
  return { alertId: `${h.deviceId}:${type}:${ts}`, deviceId: h.deviceId, storeId: h.storeId, type, ts, detail };
}

function toState(h: DeviceHealth, p: DeviceProfile | undefined): DeviceState {
  return {
    deviceId: h.deviceId, storeId: h.storeId, kind: p?.kind ?? "METER",
    status: h.offline ? "OFFLINE" : h.alerted ? "BREACH" : "OK",
    tempC: h.last?.tempC ?? null, powerW: h.last?.powerW ?? null,
    maxTempC: p?.maxTempC ?? null, lastTs: h.lastTs, breachSince: h.breachStart,
  };
}

