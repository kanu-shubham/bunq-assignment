# 4. Write path: saving a command

Files:
- `src/services/command-api/service.ts`: the HTTP handlers and the ack consumer
- `src/data/pg/commands.ts`: the SQL
- `src/platform/db/pool.ts`: transactions and connection safety

The Defrost request has been validated by the HTTP layer and reaches the `POST /api/commands` handler. The goal of this chapter: **save the command so that it is never lost, never duplicated, and is guaranteed to be sent to the device**, even if the process crashes at any line.

**Three bugs were found and fixed while writing this chapter**: a crash window in the ack consumer (lines 95–111), and two inputs that caused `500` instead of `400`/`404` (lines 64 and 78).

## Startup: seed the source of truth (line 34)

```ts
34 await repos.devices.seed(buildFleet(rt.cfg.STORES, rt.cfg.DEVICES_PER_STORE).map(d => d.profile));
```

- **Beginner:** fill the `devices` table with the simulated fleet, so commands have real devices to point at.
- **Staff:** in a real company, an asset-management system owns this table. `seed` uses `ON CONFLICT DO NOTHING`, so it's **idempotent**: three replicas can run it at once on every restart without duplicates or overwriting edits. Every startup task should be safe to run twice.

## The handler, step by step (lines 37–60)

```ts
38 const body = await req.body(CommandRequest);
```

- **Beginner:** read the JSON body and check it against the `CommandRequest` rules: `deviceId` is a string, `type` is one of DEFROST, REBOOT or SET_MAX_TEMP, and `ttlMs` is between 1 second and 1 hour (default 60 s).
- **Staff:** validate at the boundary, then trust the type. After this line, `body` is fully typed and can't contain surprises like `ttlMs: "lots"`. The default TTL lives in the schema (`src/domain/types.ts`), so every client gets the same default.

```ts
39 const key = (req.headers["idempotency-key"] as string | undefined) ?? null;
40 if (key !== null && !/^[\w-]{8,128}$/.test(key)) throw new HttpError(400, "bad_idempotency_key", ...);
```

- **Beginner:** read the optional `Idempotency-Key` header and check that it looks reasonable: 8 to 128 letters, digits, `_` or `-`.
- **Staff:** the key is optional (backward compatible with old clients), but if present it must be well-formed. A minimum length stops trivial keys like `"1"` that different clients would collide on. **Design gap to know about:** keys are unique **globally**. Once there are authenticated users, they must be scoped per client (`UNIQUE (client_id, idempotency_key)`), or two clients choosing the same key would receive **each other's** command, which is a data leak. Stripe scopes keys per account for exactly this reason.

```ts
41 const device = await repos.devices.get(body.deviceId);
42 if (!device) throw new HttpError(404, "device_not_found", ...);
43 if (body.type === "SET_MAX_TEMP" && (body.value === undefined || device.maxTempC === null))
44   throw new HttpError(400, "invalid_command", ...);
```

- **Beginner:** check the device exists, and that "set max temperature" has a value and is sent to a device that has a temperature.
- **Staff:** the zod schema checks the *shape*; this checks *business rules* that need data (does this device exist? does it have a temperature?). Those are two different validation layers. There's a small race here: the device could be deleted between this check and the insert. The foreign key on `commands.device_id` catches it, which is why you keep database constraints even when the code checks first.

```ts
46 const ctx = currentContext()!;
47 const now = Date.now();
48 const cmd: StoredCommand = {
49   ...body, commandId: randomUUID(), storeId: device.storeId, issuedAt: now, expiresAt: now + body.ttlMs,
50   status: "PENDING", ackAt: null, traceId: ctx.traceId,
51 };
```

- **Beginner:** build the command: a new random id, the device's store, when it was issued, when it expires, status `PENDING`, and the trace id of this request.
- **Staff:**
  - The **server** generates the id (`randomUUID`), not the client: ids must be unique and unguessable.
  - `expiresAt` is an **absolute** time computed once, here. The device compares it with its own clock (chapter 6). That depends on clocks being roughly in sync (NTP); with large clock drift you'd send a relative TTL instead.
  - The trace id is **stored with the command**, so the asynchronous parts later (relay, device, ack) can be tied back to this HTTP request.

```ts
52 const hash = createHash("sha256").update(JSON.stringify(body)).digest("hex");
```

- **Beginner:** make a short fingerprint of the request body.
- **Staff:** used to detect a client bug: the **same key with a different body** (line 58). This works because zod builds its output in **schema order**, so `JSON.stringify` gives the same string for the same content, whatever order the client sent the fields in. Hashing the raw request text would break on whitespace or key order.

```ts
53 const { command, created: isNew, sameRequest } = await repos.commands.create(cmd, key, hash, {
54   topic: TOPICS.commands.name, key: cmd.deviceId,
55   payload: { commandId: cmd.commandId, deviceId: cmd.deviceId, ... },
56   headers: { traceparent: toTraceparent(ctx) },
57 });
```

- **Beginner:** save the command, together with a message describing what must be sent to Kafka (topic, key, contents, trace header).
- **Staff:** **this is the heart of the write path.** The handler does *not* publish to Kafka. It hands the message to the repository, which writes it to the `outbox` table **in the same transaction** as the command (see below). The Kafka key is the device id, so all commands for one device stay in order. The payload is an explicit list of fields: never publish your whole internal row, or every internal change becomes a breaking change for consumers.

```ts
58 if (!sameRequest) throw new HttpError(422, "idempotency_key_reused", ...);
59 created.inc({ type: body.type, replay: String(!isNew) });
60 sendJson(res, isNew ? 202 : 200, command, isNew ? {} : { "idempotent-replayed": "true" });
```

- **Beginner:** if the key was used before with a different body, refuse with `422`. Count the command. Answer `202 Accepted` for a new command, or `200` with the original command for a repeat.
- **Staff:**
  - **`202`, not `200`:** "accepted, will be done later". The device hasn't run anything yet; the client polls `GET /api/commands/:id` (or watches the stream) for `APPLIED` or `EXPIRED`. Using `200` would wrongly suggest it's done.
  - The `idempotent-replayed: true` header tells the client this was a replay. Stripe does the same.
  - The `replay` label on the metric shows how often clients retry, which is a useful signal for network problems.

## The transaction (`src/data/pg/commands.ts` lines 19–38)

```ts
20 return withTx(pool, async c => {
23   const ins = await c.query<CmdRow>(
24     `INSERT INTO commands (...) VALUES ($1,...,$11)
26      ON CONFLICT (idempotency_key) DO NOTHING RETURNING *`, [...]);
```

- **Beginner:** inside a transaction, try to insert the command. If a command with the same idempotency key already exists, insert nothing.
- **Staff:**
  - **Parameters (`$1…$11`), never string concatenation:** this is what prevents SQL injection.
  - **`ON CONFLICT DO NOTHING` handles the race correctly.** Picture two retries of the same request arriving at the same moment on two servers. Both try to insert. Postgres's unique index makes the second **wait** until the first transaction commits, then it inserts nothing. Exactly one command, guaranteed by the database, with no locks in application code. "Check if exists, then insert" in two statements would let both pass the check. The contract test proves it: 3 concurrent requests → 1 command, 1 outbox row.
  - **NULL keys never conflict** in a unique index, so commands without a key are always inserted.
  - `RETURNING *` gives back the row in the same round trip.

```ts
29 if (!ins.rows[0]) {
30   const prior = await c.query<CmdRow>("SELECT * FROM commands WHERE idempotency_key = $1", [key]);
31   return { created: false, command: map(prior.rows[0]!), sameRequest: prior.rows[0]!.request_hash === hash };
32 }
```

- **Beginner:** if nothing was inserted, the key was used before: load that earlier command and report whether the request body matches.
- **Staff:** in `READ COMMITTED` (the default), each statement sees data committed before **it** started. So this `SELECT` sees the row the racing transaction just committed. **Note the outbox is not written on this path**: a retried request creates no second event.

```ts
34 await c.query("INSERT INTO outbox (topic, message_key, payload, headers) VALUES ($1, $2, $3, $4)",
35   [msg.topic, msg.key, JSON.stringify(msg.payload), JSON.stringify(msg.headers)]);
36 return { created: true, command: map(ins.rows[0]), sameRequest: true };
```

- **Beginner:** in the same transaction, write the message that must be sent to Kafka into the `outbox` table.
- **Staff:** **the transactional outbox.** Command and event commit **together or not at all**. Compare the alternatives:
  - *Save, then publish to Kafka:* crash in between → command saved, never sent.
  - *Publish, then save:* crash in between → command sent, no record of it.
  - *Outbox:* one atomic commit. A separate relay (chapter 5) publishes the row later, retrying until Kafka confirms.

  An insert trigger also sends `NOTIFY outbox` on commit (`migrations/002_commands_outbox.sql`), which wakes the relay immediately.

```ts
49 async markAcked(id, status, ackAt) {
51   const r = await pool.query<CmdRow>(
52     "UPDATE commands SET status = $2, ack_at = $3 WHERE command_id = $1 AND status IN ('PENDING', 'SENT') RETURNING *", ...);
54   return r.rows[0] ? map(r.rows[0]) : null;
```

- **Beginner:** record the device's answer, but only if the command hasn't already been answered.
- **Staff:** **a state machine enforced in the `WHERE` clause.** `PENDING → SENT → APPLIED | EXPIRED | REJECTED`, and terminal states never change. A duplicate ack (Kafka redelivery) matches no row and changes nothing. This is a **compare-and-set** in one atomic statement, with no read-then-write race. `markSent` (`WHERE status = 'PENDING'`) works the same way, so a fast ack that lands *before* the relay marks the command as sent is never overwritten back to `SENT`.

## Transactions and connection safety (`src/platform/db/pool.ts`)

```ts
47 export async function checkout(pool: Pool) {
48   const client = await pool.connect();
50   const onError = (err: unknown) => { broken = err; };
51   client.on("error", onError);
54   release: (err?: unknown) => {
55     client.off("error", onError);
56     const destroy = broken !== undefined || isConnectionError(err);
57     client.release(destroy ? (broken instanceof Error ? broken : true) : undefined);
```

- **Beginner:** borrow a database connection from the pool. While we hold it, listen for errors. When we give it back, throw it away if it broke.
- **Staff:** **found by the chaos test** (`scripts/chaos.sh db-outage`). node-postgres only listens for errors on *idle* pooled connections. When Postgres restarted, a connection that was **checked out** mid-transaction emitted `error` with no listener, which crashed the outbox relay. Two rules come out of it:
  1. Always attach an error listener to long-lived emitters (connections, sockets, streams).
  2. `release(true)` **destroys** a broken connection instead of handing it to the next caller, who would otherwise get a dead socket.

```ts
75 export async function withTx<T>(pool, fn, o = {}) {
76   for (let attempt = 0; ; attempt++) {
80     await client.query(`BEGIN ISOLATION LEVEL ${o.isolation ?? "READ COMMITTED"}`);
81     const result = await fn(client);
82     await client.query("COMMIT");
83     return result;
84   } catch (err) {
86     await client.query("ROLLBACK").catch(() => {});
87     const code = (err as { code?: string }).code;
88     if (code && RETRYABLE.has(code) && attempt < (o.retries ?? 3)) continue;
89     throw err;
90   } finally {
91     release(failure);
```

- **Beginner:** start a transaction, run the work, commit. If anything fails, undo everything (rollback). For two special errors, try again from the start.
- **Staff:**
  - **All queries in a transaction must use the same connection** (`client`, not `pool.query`). A transaction belongs to a connection. Using `pool.query` inside would run on a different connection, outside the transaction. That bug is easy to write and silent.
  - `40001` (serialization failure) and `40P01` (deadlock) are **normal** under concurrency: the database picks a victim and aborts it, and the correct response is to rerun the whole transaction. Every other error is thrown.
  - `ROLLBACK` failures are ignored: if the connection is dead, the server rolls back anyway.
  - **Because `fn` can run more than once, it must not have side effects outside the database.** The outbox relay publishes to Kafka *inside* its transaction, so a retried transaction means a duplicate publish. That's acceptable only because consumers dedupe on `commandId`.
  - **The unknown-outcome problem:** if the connection dies *during* `COMMIT`, you can't know whether it committed. A blind retry might insert twice. The idempotency key makes that retry safe: the second attempt finds the first command.

## Optimistic concurrency (lines 72–90, and `src/data/pg/devices.ts` lines 35–36)

```ts
77 if (!ifMatch) throw new HttpError(428, "precondition_required", "send If-Match with the ETag you read");
78 const expected = Number(String(ifMatch).replace(/^W\//, "").replace(/"/g, ""));
79 if (!Number.isInteger(expected) || expected < 1) throw new HttpError(400, "bad_if_match", ...);
81 const r = await repos.devices.updateMaxTemp(req.params.id!, maxTempC, expected);
```

- **Beginner:** changing a threshold **requires** the version you read (`If-Match`). Turn it into a number; reject it if it isn't one.
- **Staff:**
  - `428 Precondition Required` forces clients to use optimistic concurrency: no blind overwrites.
  - **Fixed while writing this:** `If-Match: abc` used to become `NaN`, Postgres rejected it as an invalid integer, and the client got a `500` for its own mistake. Rule: **a client mistake must never be a 500**. 500s page the on-call engineer and hide real problems.
  - `W/"3"` is a "weak" ETag that some proxies produce; it's accepted too.

```sql
35 UPDATE devices SET max_temp_c = $2, version = version + 1, updated_at = clock_timestamp()
36 WHERE device_id = $1 AND ($3::int IS NULL OR version = $3) RETURNING *
```

- **Beginner:** change the threshold and increase the version, but only if the version is still the one the client read.
- **Staff:** the check and the write are **one statement**, so no other transaction can sneak in between. If it returns no row, a second query tells "not found" (`404`) apart from "someone changed it first" (`412`, which includes the current row so the client can show what changed). `clock_timestamp()` instead of `now()`: `now()` is the *transaction* start time, which matters for the polling CDC mode's `updated_at > ?` query.

## Fixed: a 500 for a client typo (line 64)

```ts
64 if (!UUID.test(req.params.id!)) throw new HttpError(404, "not_found", "no such command");
```

- **Beginner:** if the id doesn't look like a UUID, say "not found" straight away.
- **Staff:** the `command_id` column is type `uuid`; Postgres rejects `GET /api/commands/not-a-uuid` with an error, which became a `500`. Validate the shape of path parameters before they reach the database.

## The ack consumer and its crash window (lines 95–111)

```ts
102 const updated = await repos.commands.markAcked(ack.commandId, ack.status, ack.ts);
103 if (updated) log.info("command acked", ...);
104 const cmd = updated ?? await repos.commands.get(ack.commandId);
105 if (!cmd || cmd.status !== "APPLIED" || cmd.type !== "SET_MAX_TEMP" || cmd.value === undefined) return;
109 const device = await repos.devices.get(cmd.deviceId);
110 if (device && device.maxTempC !== cmd.value) await repos.devices.updateMaxTemp(cmd.deviceId, cmd.value);
```

- **Beginner:** when a device answers, record the answer. If it was an applied "set max temperature", save the new threshold in the `devices` table.
- **Staff:** **this was a bug, found while writing this chapter.** The original code was:

  ```ts
  const cmd = await repos.commands.markAcked(...);
  if (!cmd) return;                       // "already acked"
  ... updateMaxTemp(...)
  ```

  Two writes, no transaction. If the process crashed **between** them, Kafka redelivered the ack, `markAcked` returned `null` (already acked), the handler returned early, and **the threshold update was lost forever**, although the device had applied it. Each step was idempotent on its own; the *sequence* wasn't.

  The fix: on redelivery, look the command up (line 104) and **finish whatever is still missing**. The update only runs if the value actually differs (line 110), so a redelivery doesn't bump the version again. **Lesson:** for every multi-step handler in an at-least-once system, ask "what happens if we crash between step N and N+1, and the message comes back?" Alternatives: put both writes in one transaction, or make step 2 driven by the state of step 1 (what this fix does).

  And why update the **database** rather than the `device.registry` topic? With CDC, the database is the only writer of that topic. Writing to it directly would create a second source of truth that the next CDC event silently overwrites (chapter 5 of the guide).
