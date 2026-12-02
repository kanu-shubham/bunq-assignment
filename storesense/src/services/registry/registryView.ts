import type { Bus } from "../../platform/bus/Bus.js";
import { waitForCatchUp } from "../../platform/bus/Bus.js";
import type { Logger } from "../../platform/log.js";
import { TOPICS } from "../../domain/topics.js";
import { DEVICE_KINDS, type DeviceProfile } from "../../domain/types.js";

/**
 * Map a device.registry value to a DeviceProfile. Accepts both shapes:
 *  - camelCase from the simulated CDC poller
 *  - the snake_case row Debezium emits (after ExtractNewRecordState)
 * Keeping this mapping in ONE place stops database column names leaking into every service.
 */
export function toProfile(v: unknown): DeviceProfile | null {
  if (!v || typeof v !== "object") return null;
  const o = v as Record<string, unknown>;
  const deviceId = (o.deviceId ?? o.device_id) as string | undefined;
  const storeId = (o.storeId ?? o.store_id) as string | undefined;
  const kind = o.kind as DeviceProfile["kind"];
  if (!deviceId || !storeId || !DEVICE_KINDS.includes(kind)) return null;
  const max = o.maxTempC ?? o.max_temp_c;
  return { deviceId, storeId, kind, model: String(o.model ?? ""), firmware: String(o.firmware ?? ""), maxTempC: typeof max === "number" ? max : null };
}

/**
 * A local, fully-replicated, always-current copy of device.registry (what
 * Kafka Streams calls a GlobalKTable). Small (about 10 MB at 50,000 devices),
 * so every instance holds all of it and lookups are memory reads.
 *
 * Two production details:
 *  1. It uses a fresh consumer group per process start (ephemeral), so it
 *     always re-reads the compacted topic from the beginning. A normal,
 *     durable group would resume from its committed offset and miss the
 *     devices that didn't change since.
 *  2. start() BLOCKS until the view has caught up with the topic's end, so
 *     callers can't join stream events against a half-loaded table.
 */
export class RegistryView {
  private rows = new Map<string, DeviceProfile>();
  loaded = false;
  private listeners: Array<(p: DeviceProfile | null, id: string) => void> = [];

  constructor(private bus: Bus, private groupId: string, private log: Logger) {}

  onChange(fn: (p: DeviceProfile | null, id: string) => void) { this.listeners.push(fn); }

  async start(timeoutMs = 30_000) {
    const sub = await this.bus.subscribe<unknown>(TOPICS.registry.name, this.groupId, m => {
      if (m.value === null) { this.rows.delete(m.key); this.listeners.forEach(l => l(null, m.key)); return; } // tombstone: device deleted
      const p = toProfile(m.value);
      if (!p) { this.log.warn("unparseable registry record", { key: m.key }); return; }
      this.rows.set(m.key, p);
      this.listeners.forEach(l => l(p, m.key));
    }, { fromBeginning: true });
    await waitForCatchUp(this.bus, TOPICS.registry.name, sub, { timeoutMs, log: this.log });
    this.loaded = true;
    this.log.info("registry view loaded", { devices: this.rows.size });
  }

  get(id: string) { return this.rows.get(id); }
  all() { return [...this.rows.values()]; }
  get size() { return this.rows.size; }
}
