import { z } from "zod";

export const DEVICE_KINDS = ["FREEZER", "FRIDGE", "HVAC", "METER"] as const;
export type DeviceKind = (typeof DEVICE_KINDS)[number];

/** device.registry value: what the asset DB knows about a device (CDC in production). */
export interface DeviceProfile {
  deviceId: string;
  storeId: string;
  kind: DeviceKind;
  model: string;
  firmware: string;
  maxTempC: number | null; // null = no temperature rule (energy meters)
}

/**
 * What arrives on telemetry.raw. Old firmware reports Fahrenheit, so either
 * tempC or tempF may be present. Ranges are business rules: a freezer can't read +200 °C.
 */
export const RawReading = z
  .object({
    eventId: z.string().min(3),
    deviceId: z.string().min(1),
    storeId: z.string().min(1),
    ts: z.number().int().positive(),
    tempC: z.number().min(-60).max(80).optional(),
    tempF: z.number().min(-76).max(176).optional(),
    powerW: z.number().min(0).max(50_000).optional(),
    compressorOn: z.boolean().optional(),
    doorOpen: z.boolean().optional(),
  })
  .refine(r => !(r.tempC !== undefined && r.tempF !== undefined), "both tempC and tempF present");
export type RawReading = z.infer<typeof RawReading>;

/** telemetry.clean value: validated, SI units, deduplicated. */
export interface CleanReading {
  eventId: string;
  deviceId: string;
  storeId: string;
  ts: number;
  tempC: number | null;
  powerW: number | null;
  compressorOn: boolean | null;
  doorOpen: boolean | null;
}

export type HealthStatus = "OK" | "BREACH" | "OFFLINE";

/** device.state value: latest reading + health, last-write-wins. */
export interface DeviceState {
  deviceId: string;
  storeId: string;
  kind: DeviceKind;
  status: HealthStatus;
  tempC: number | null;
  powerW: number | null;
  maxTempC: number | null;
  lastTs: number;
  breachSince: number | null;
}

export type AlertType = "TEMP_BREACH" | "TEMP_RESOLVED" | "OFFLINE" | "BACK_ONLINE";
export interface Alert {
  alertId: string;
  deviceId: string;
  storeId: string;
  type: AlertType;
  ts: number;
  detail: string;
}

export interface Prediction {
  deviceId: string;
  storeId: string;
  ts: number;
  dutyCycle: number;   // share of readings with compressor on
  tempTrend: number;   // °C per minute, least-squares slope
  risk: number;        // 0..1
  modelVersion: string;
}

export interface WorkOrder {
  workOrderId: string;
  deviceId: string;
  storeId: string;
  openedAt: number;
  risk: number;
  status: "OPEN" | "CLOSED";
}

export const CommandRequest = z.object({
  deviceId: z.string().min(1),
  type: z.enum(["DEFROST", "REBOOT", "SET_MAX_TEMP"]),
  value: z.number().optional(),
  ttlMs: z.number().int().min(1_000).max(3_600_000).default(60_000),
});
export type CommandRequest = z.infer<typeof CommandRequest>;

export interface Command extends CommandRequest {
  commandId: string;
  storeId: string;
  issuedAt: number;
  expiresAt: number;
}

export type AckStatus = "APPLIED" | "EXPIRED" | "REJECTED";
export interface CommandAck {
  commandId: string;
  deviceId: string;
  status: AckStatus;
  ts: number;
}
