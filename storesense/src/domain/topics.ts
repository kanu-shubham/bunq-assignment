/** Topic catalogue: name, partitions, cleanup policy. Every topic is keyed by deviceId unless noted. */
export const TOPICS = {
  telemetryRaw:   { name: "telemetry.raw",           partitions: 24, compact: false, retentionMs: 3 * 864e5 },
  telemetryClean: { name: "telemetry.clean",         partitions: 24, compact: false, retentionMs: 7 * 864e5 },
  telemetryDlq:   { name: "telemetry.dlq",           partitions: 3,  compact: false, retentionMs: 14 * 864e5 },
  registry:       { name: "device.registry",         partitions: 12, compact: true },
  state:          { name: "device.state",            partitions: 24, compact: true },
  alerts:         { name: "device.alerts",           partitions: 12, compact: false, retentionMs: 30 * 864e5 },
  predictions:    { name: "maintenance.predictions", partitions: 12, compact: false, retentionMs: 30 * 864e5 },
  workOrders:     { name: "maintenance.workorders",  partitions: 6,  compact: true },
  commands:       { name: "device.commands",         partitions: 12, compact: false, retentionMs: 7 * 864e5 },
  commandAcks:    { name: "device.command.acks",     partitions: 12, compact: false, retentionMs: 7 * 864e5 },
} as const;

export type TopicName = (typeof TOPICS)[keyof typeof TOPICS]["name"];
export const ALL_TOPICS = Object.values(TOPICS);
