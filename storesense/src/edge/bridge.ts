import type { Bus } from "../bus/Bus.js";
import { TOPICS } from "../domain/topics.js";
import type { Command, CommandAck } from "../domain/types.js";
import type { StoreGateway, Uplink } from "./gateway.js";

/**
 * The MQTT->Kafka bridge: the delivery boundary. Each uplink call resolves only
 * after Kafka accepted the write, which is when the real bridge would send PUBACK.
 * It forwards raw bytes untouched; parsing happens downstream, so a parser bug
 * can be fixed and telemetry.raw replayed without losing anything.
 */
export class Bridge implements Uplink {
  private gateways = new Map<string, StoreGateway>();
  constructor(private bus: Bus) {}

  register(gw: StoreGateway) { this.gateways.set(gw.storeId, gw); }

  async telemetry(storeId: string, deviceId: string, payload: string, deviceTs: number) {
    await this.bus.publish(TOPICS.telemetryRaw.name, {
      key: deviceId,
      value: payload,
      timestamp: deviceTs, // device time becomes the record timestamp
      headers: { storeId, mqttTopic: `stores/${storeId}/devices/${deviceId}/telemetry` },
    });
  }

  async ack(storeId: string, ack: CommandAck) {
    await this.bus.publish(TOPICS.commandAcks.name, { key: ack.deviceId, value: ack, headers: { storeId } });
  }

  /** Cloud-to-device: device.commands -> the store's gateway (MQTT QoS 1, persistent session). */
  async start() {
    await this.bus.subscribe<Command>(TOPICS.commands.name, "bridge-commands", m => {
      if (m.value) this.gateways.get(m.value.storeId)?.receiveCommand(m.value);
    });
  }
}
