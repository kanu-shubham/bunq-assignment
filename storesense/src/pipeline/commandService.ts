import { randomUUID } from "node:crypto";
import type { Bus } from "../bus/Bus.js";
import { TOPICS } from "../domain/topics.js";
import type { Command, CommandAck, CommandRequest } from "../domain/types.js";
import { RegistryView } from "./registry.js";

export class CommandError extends Error {}

/**
 * Cloud-to-device commands: API -> device.commands -> bridge -> gateway -> device,
 * and device.command.acks back. Every command carries an expiry checked at the edge.
 * SET_MAX_TEMP updates the registry once the device confirms, so the health
 * processor picks up the new threshold through its registry view.
 */
export class CommandService {
  private registry: RegistryView;
  private pending = new Map<string, Command>();
  constructor(private bus: Bus) { this.registry = new RegistryView(bus, "command-registry"); }

  async start() {
    await this.registry.start();
    await this.bus.subscribe<CommandAck>(TOPICS.commandAcks.name, "command-service", async m => {
      const ack = m.value;
      const cmd = ack && this.pending.get(ack.commandId);
      if (!ack || !cmd) return;
      this.pending.delete(ack.commandId);
      if (ack.status === "APPLIED" && cmd.type === "SET_MAX_TEMP" && cmd.value !== undefined) {
        const profile = this.registry.get(cmd.deviceId);
        if (profile) await this.bus.publish(TOPICS.registry.name, { key: cmd.deviceId, value: { ...profile, maxTempC: cmd.value } });
      }
    });
  }

  async issue(req: CommandRequest): Promise<Command> {
    const profile = this.registry.get(req.deviceId);
    if (!profile) throw new CommandError(`unknown device ${req.deviceId}`);
    if (req.type === "SET_MAX_TEMP" && (req.value === undefined || profile.maxTempC === null))
      throw new CommandError("SET_MAX_TEMP needs a value and a temperature device");
    const now = Date.now();
    const cmd: Command = { ...req, commandId: randomUUID(), storeId: profile.storeId, issuedAt: now, expiresAt: now + req.ttlMs };
    this.pending.set(cmd.commandId, cmd);
    await this.bus.publish(TOPICS.commands.name, { key: cmd.deviceId, value: cmd });
    return cmd;
  }
}
