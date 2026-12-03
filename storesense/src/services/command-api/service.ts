import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import { currentContext, toTraceparent } from "../../platform/context.js";
import { HttpError, Router, sendJson } from "../../platform/http.js";
import type { Runtime, ServiceModule } from "../../runtime.js";
import type { StoredCommand } from "../../data/index.js";
import { TOPICS } from "../../domain/topics.js";
import { CommandRequest, type CommandAck } from "../../domain/types.js";
import { buildFleet } from "../edge/devices.js";

const PatchDevice = z.object({ maxTempC: z.number().min(-60).max(80) });
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The write side for commands and device settings. Postgres is the source of truth.
 *
 *  POST  /api/commands               Idempotency-Key header makes retries safe
 *  GET   /api/commands/:id
 *  GET   /api/admin/devices/:id      returns an ETag (the row version)
 *  PATCH /api/admin/devices/:id      requires If-Match: optimistic concurrency
 *
 * Writes never touch Kafka directly. A command is saved together with its
 * outbox row in one transaction; the outbox relay publishes it. Device
 * changes reach Kafka through CDC. So there is no dual write anywhere.
 */
export const commandApiService: ServiceModule = {
  name: "command-api",
  async start(rt: Runtime) {
    const [bus, repos] = await Promise.all([rt.bus(), rt.repos()]);
    const log = rt.log.child({ component: "command-api" });
    const created = rt.metrics.counter("commands_created_total", "Commands accepted, by type and whether it was an idempotent replay");

    // Stand-in for the asset-management system populating the devices table.
    await repos.devices.seed(buildFleet(rt.cfg.STORES, rt.cfg.DEVICES_PER_STORE).map(d => d.profile));

    const router = new Router()
      .post("/api/commands", async (req, res) => {
        const body = await req.body(CommandRequest);
        const key = (req.headers["idempotency-key"] as string | undefined) ?? null;
        if (key !== null && !/^[\w-]{8,128}$/.test(key)) throw new HttpError(400, "bad_idempotency_key", "Idempotency-Key must be 8-128 chars of [A-Za-z0-9_-]");
        const device = await repos.devices.get(body.deviceId);
        if (!device) throw new HttpError(404, "device_not_found", `unknown device ${body.deviceId}`);
        if (body.type === "SET_MAX_TEMP" && (body.value === undefined || device.maxTempC === null))
          throw new HttpError(400, "invalid_command", "SET_MAX_TEMP needs a value and a temperature device");

        const ctx = currentContext()!;
        const now = Date.now();
        const cmd: StoredCommand = {
          ...body, commandId: randomUUID(), storeId: device.storeId, issuedAt: now, expiresAt: now + body.ttlMs,
          status: "PENDING", ackAt: null, traceId: ctx.traceId,
        };
        const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
        const { command, created: isNew, sameRequest } = await repos.commands.create(cmd, key, hash, {
          topic: TOPICS.commands.name, key: cmd.deviceId,
          payload: { commandId: cmd.commandId, deviceId: cmd.deviceId, storeId: cmd.storeId, type: cmd.type, value: cmd.value, ttlMs: cmd.ttlMs, issuedAt: cmd.issuedAt, expiresAt: cmd.expiresAt },
          headers: { traceparent: toTraceparent(ctx) },
        });
        if (!sameRequest) throw new HttpError(422, "idempotency_key_reused", "this Idempotency-Key was used with a different request body");
        created.inc({ type: body.type, replay: String(!isNew) });
        sendJson(res, isNew ? 202 : 200, command, isNew ? {} : { "idempotent-replayed": "true" });
      })
      .get("/api/commands/:id", async (req, res) => {
        // Validate the id's shape first: Postgres would reject a non-UUID with an error, i.e. a 500 for a client typo.
        if (!UUID.test(req.params.id!)) throw new HttpError(404, "not_found", "no such command");
        const c = await repos.commands.get(req.params.id!);
        if (!c) throw new HttpError(404, "not_found", "no such command");
        sendJson(res, 200, c);
      })
      .get("/api/admin/devices/:id", async (req, res) => {
        const d = await repos.devices.get(req.params.id!);
        if (!d) throw new HttpError(404, "not_found", "no such device");
        sendJson(res, 200, d, { etag: `"${d.version}"` });
      })
      .patch("/api/admin/devices/:id", async (req, res) => {
        const ifMatch = req.headers["if-match"];
        if (!ifMatch) throw new HttpError(428, "precondition_required", "send If-Match with the ETag you read");
        // ETags are quoted strings, possibly weak (W/"3"). Anything that isn't our version number is a client error.
        const expected = Number(String(ifMatch).replace(/^W\//, "").replace(/"/g, ""));
        if (!Number.isInteger(expected) || expected < 1) throw new HttpError(400, "bad_if_match", "If-Match must be the ETag returned by GET");
        const { maxTempC } = await req.body(PatchDevice);
        const r = await repos.devices.updateMaxTemp(req.params.id!, maxTempC, expected);
        if (!r.ok && r.reason === "not_found") throw new HttpError(404, "not_found", "no such device");
        if (!r.ok && r.reason === "version_conflict") {
          throw new HttpError(412, "version_conflict", "device changed since you read it; reload and retry", { current: r.current });
        }
        if (r.ok) {
          log.info("device threshold changed", { deviceId: r.device.deviceId, maxTempC, version: r.device.version });
          sendJson(res, 200, r.device, { etag: `"${r.device.version}"` });
        }
      });

    // Acks from devices: advance the command's state machine, then do any follow-up work.
    //
    // Crash window: markAcked and the device update are two separate writes. If we crash
    // between them, Kafka redelivers the ack, markAcked returns null ("already acked"),
    // and a naive handler would return early and lose the follow-up forever. So on a
    // redelivery we look the command up anyway and finish whatever is still missing.
    // Each step is idempotent, so running the handler twice is harmless.
    await bus.subscribe<CommandAck>(TOPICS.commandAcks.name, "command-acks", async m => {
      const ack = m.value;
      if (!ack) return;
      const updated = await repos.commands.markAcked(ack.commandId, ack.status, ack.ts);
      if (updated) log.info("command acked", { commandId: updated.commandId, status: ack.status, type: updated.type });
      const cmd = updated ?? await repos.commands.get(ack.commandId);
      if (!cmd || cmd.status !== "APPLIED" || cmd.type !== "SET_MAX_TEMP" || cmd.value === undefined) return;
      // SET_MAX_TEMP: update the database; CDC carries the change to every service.
      // (Writing straight to device.registry would create a second source of truth that
      // the next CDC event silently overwrites.)
      const device = await repos.devices.get(cmd.deviceId);
      if (device && device.maxTempC !== cmd.value) await repos.devices.updateMaxTemp(cmd.deviceId, cmd.value);
    });

    await rt.serveHttp("command-api", rt.cfg.COMMAND_API_PORT, router);
  },
};
