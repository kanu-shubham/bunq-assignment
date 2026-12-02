import type { Logger } from "../log.js";
import type { Bus } from "./Bus.js";
import { KafkaBus } from "./KafkaBus.js";
import { MemoryBus } from "./MemoryBus.js";

export function createBus(kind: "memory" | "kafka", brokers: string[], log: Logger, clientId?: string): Bus {
  return kind === "kafka" ? new KafkaBus(brokers, log, clientId) : new MemoryBus();
}
export * from "./Bus.js";
