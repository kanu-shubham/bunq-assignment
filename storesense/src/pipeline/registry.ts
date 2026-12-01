import type { Bus } from "../bus/Bus.js";
import { TOPICS } from "../domain/topics.js";
import type { DeviceProfile } from "../domain/types.js";

/**
 * A local, fully-replicated view of device.registry (what Kafka Streams calls a
 * GlobalKTable). Small: one row per device. Each service that needs thresholds keeps one.
 */
export class RegistryView {
  private rows = new Map<string, DeviceProfile>();
  constructor(private bus: Bus, private groupId: string) {}
  async start() {
    await this.bus.subscribe<DeviceProfile>(TOPICS.registry.name, this.groupId, m => {
      if (m.value === null) this.rows.delete(m.key); else this.rows.set(m.key, m.value);
    }, { fromBeginning: true });
  }
  get(id: string) { return this.rows.get(id); }
  all() { return [...this.rows.values()]; }
}
