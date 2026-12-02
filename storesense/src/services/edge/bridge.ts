import type { Bus } from "../../platform/bus/Bus.js";
import { Batcher } from "../../platform/concurrency/batcher.js";
import type { Registry } from "../../platform/metrics.js";
import { TOPICS } from "../../domain/topics.js";
import type { Command, CommandAck } from "../../domain/types.js";
import type { StoreGateway, Uplink } from "./gateway.js";

interface RawRecord { key: string; value: string; timestamp: number; headers: Record<string, string> }

/**
 * The MQTT->Kafka bridge: the delivery boundary. Each uplink call resolves
 * only after Kafka accepted the write (when a real bridge would send PUBACK).
 *
 * Group commit: hundreds of gateways call telemetry() concurrently; the
 * Batcher collects them for up to 10 ms or 500 records and sends ONE produce
 * request, then resolves every caller. Throughput goes up by orders of
 * magnitude for a few ms of added latency, and each caller still gets its own
 * "Kafka has it" confirmation.
 */
export class Bridge implements Uplink {
  private gateways = new Map<string, StoreGateway>();
  private raw: Batcher<RawRecord>;

  constructor(private bus: Bus, metrics: Registry) {
    const batchSize = metrics.histogram("bridge_batch_size", "Records per produce request", [1, 5, 10, 25, 50, 100, 250, 500]);
    const batchMs = metrics.histogram("bridge_batch_flush_seconds", "Produce request latency");
    this.raw = new Batcher<RawRecord>({
      maxSize: 500, maxWaitMs: 10, maxPending: 20_000,
      flush: items => this.bus.publish(TOPICS.telemetryRaw.name, items),
      onFlush: (n, ms) => { batchSize.observe(n); batchMs.observe(ms / 1000); },
    });
  }

  register(gw: StoreGateway) { this.gateways.set(gw.storeId, gw); }

  telemetry(storeId: string, deviceId: string, payload: string, deviceTs: number) {
    return this.raw.add({
      key: deviceId,
      value: payload,          // raw bytes, untouched: parse downstream so a parser bug never loses data
      timestamp: deviceTs,     // device time becomes the record timestamp (event time)
      headers: { storeId, mqttTopic: `stores/${storeId}/devices/${deviceId}/telemetry` },
    });
  }

  async ack(storeId: string, ack: CommandAck, traceparent?: string) {
    await this.bus.publish(TOPICS.commandAcks.name, { key: ack.deviceId, value: ack, headers: { storeId, ...(traceparent ? { traceparent } : {}) } });
  }

  /** Cloud-to-device: device.commands -> the store's gateway (MQTT QoS 1, persistent session). */
  async start() {
    await this.bus.subscribe<Command>(TOPICS.commands.name, "bridge-commands", m => {
      if (m.value) this.gateways.get(m.value.storeId)?.receiveCommand(m.value, m.headers.traceparent);
    });
  }

  drain() { return this.raw.drain(); }
}
