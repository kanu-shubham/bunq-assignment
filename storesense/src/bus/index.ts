import type { Config } from "../config.js";
import type { Bus } from "./Bus.js";
import { KafkaBus } from "./KafkaBus.js";
import { MemoryBus } from "./MemoryBus.js";

export function createBus(cfg: Config): Bus {
  return cfg.bus === "kafka" ? new KafkaBus(cfg.kafkaBrokers) : new MemoryBus();
}
export type { Bus } from "./Bus.js";
