import type { Command, DeviceKind, DeviceProfile } from "../../domain/types.js";

export type FaultMode = "NONE" | "DEGRADING" | "FAILED" | "DEAD";

interface Physics { setpoint: number; maxTempC: number | null; ambient: number; coolPerStep: number; warmPerStep: number }
const PHYSICS: Record<DeviceKind, Physics> = {
  FREEZER: { setpoint: -20, maxTempC: -15, ambient: 20, coolPerStep: 1.5, warmPerStep: 0.6 },
  FRIDGE:  { setpoint: 3,   maxTempC: 6,   ambient: 20, coolPerStep: 0.5, warmPerStep: 0.35 },
  HVAC:    { setpoint: 21,  maxTempC: 27,  ambient: 30, coolPerStep: 0.4, warmPerStep: 0.25 },
  METER:   { setpoint: 0,   maxTempC: null, ambient: 0, coolPerStep: 0, warmPerStep: 0 },
};

/**
 * A simulated device with a crude thermostat model. Fault modes let the demo
 * show every path: DEGRADING (cooling slowly fails -> duty cycle rises -> risk -> breach),
 * FAILED (compressor dead -> fast breach), DEAD (silent -> OFFLINE).
 */
export class SimDevice {
  readonly physics: Physics;
  tempC: number;
  compressorOn = false;
  efficiency = 1;            // 1 = healthy, falls while DEGRADING
  fault: FaultMode = "NONE";
  sendGarbageNext = false;
  defrostSteps = 0;

  constructor(readonly profile: DeviceProfile, readonly legacyFahrenheit: boolean) {
    this.physics = PHYSICS[profile.kind];
    this.tempC = this.physics.setpoint + (Math.random() - 0.5) * 2;
  }

  /** Advance one tick; returns the payload the device would send, or null if silent. */
  step(now: number): Record<string, unknown> | null {
    if (this.fault === "DEAD") return null;
    const { kind, deviceId, storeId } = this.profile;

    if (kind === "METER") {
      const base = 4_000 + 1_500 * Math.sin(now / 60_000);
      return { deviceId, storeId, ts: now, powerW: Math.round(base + Math.random() * 400) };
    }

    const p = this.physics;
    if (this.fault === "DEGRADING") this.efficiency = Math.max(0.15, this.efficiency - 0.01);
    const cooling = this.fault === "FAILED" ? 0 : p.coolPerStep * this.efficiency;

    if (this.defrostSteps > 0) { this.defrostSteps--; this.compressorOn = false; }
    else if (this.tempC > p.setpoint + 1) this.compressorOn = true;
    else if (this.tempC < p.setpoint - 1) this.compressorOn = false;

    const doorOpen = Math.random() < 0.04;
    const pull = (p.ambient - this.tempC) / 40; // warms faster when far below ambient
    this.tempC += p.warmPerStep * Math.max(0.2, pull) + (doorOpen ? 0.5 : 0) - (this.compressorOn ? cooling : 0);
    this.tempC += (Math.random() - 0.5) * 0.15;

    const powerW = this.compressorOn ? Math.round(450 / Math.max(this.efficiency, 0.3) + Math.random() * 30) : Math.round(15 + Math.random() * 5);
    const t = Math.round(this.tempC * 100) / 100;
    const base = { deviceId, storeId, ts: now, powerW, compressorOn: this.compressorOn, doorOpen };
    return this.legacyFahrenheit ? { ...base, tempF: Math.round((t * 9 / 5 + 32) * 100) / 100 } : { ...base, tempC: t };
  }

  /** Apply a cloud-to-device command. Returns false if the device can't do it. */
  apply(cmd: Command): boolean {
    switch (cmd.type) {
      case "DEFROST":
        if (this.profile.kind !== "FREEZER" && this.profile.kind !== "FRIDGE") return false;
        this.defrostSteps = 3;
        if (this.fault === "DEGRADING") { this.fault = "NONE"; this.efficiency = 1; } // ice build-up cleared
        return true;
      case "REBOOT":
        if (this.fault === "FAILED") this.fault = "NONE";
        this.efficiency = Math.max(this.efficiency, 0.8);
        return true;
      case "SET_MAX_TEMP":
        return this.physics.maxTempC !== null;
    }
  }
}

export function buildFleet(stores: number, perStore: number): SimDevice[] {
  const kinds: DeviceKind[] = ["FREEZER", "FREEZER", "FRIDGE", "FRIDGE", "FREEZER", "HVAC", "METER", "FRIDGE"];
  const fleet: SimDevice[] = [];
  for (let s = 1; s <= stores; s++) {
    const storeId = `store-${String(s).padStart(3, "0")}`;
    for (let d = 1; d <= perStore; d++) {
      const kind = kinds[(d - 1) % kinds.length]!;
      const legacy = (s + d) % 9 === 0;                  // ~1 in 9 devices on old Fahrenheit firmware
      const profile: DeviceProfile = {
        deviceId: `${storeId}-${kind.toLowerCase()}-${String(d).padStart(2, "0")}`,
        storeId, kind,
        model: { FREEZER: "CF-900", FRIDGE: "RF-450", HVAC: "AC-2200", METER: "EM-10" }[kind],
        firmware: legacy ? "1.4.2" : "3.1.0",
        maxTempC: PHYSICS[kind].maxTempC,
      };
      fleet.push(new SimDevice(profile, legacy));
    }
  }
  return fleet;
}
