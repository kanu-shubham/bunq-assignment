# 6. Edge: the store gateway and the bridge

Files:
- `src/services/edge/gateway.ts`: one gateway per store, with a local outbox
- `src/services/edge/bridge.ts`: the MQTT → Kafka bridge (the delivery boundary)
- `src/services/edge/devices.ts`: simulated devices (physics, faults)

In reality, the gateway is a small computer **in each store**, devices talk to it over MQTT, and a bridge in the cloud moves messages into Kafka. Here all three are simulated in one service, but the delivery logic is the real thing.

The Defrost command arrives from Kafka (`device.commands`), reaches the right store's gateway, the freezer runs it, and an ack travels back.

**Two bugs were fixed while writing this chapter:** duplicate commands ran twice (lines 66–73), and a backlog drained one row at a time (lines 79–102).

## State of one gateway (`gateway.ts` lines 20–35)

```ts
21 private outbox: OutboxRow[] = [];
22 private seq = 0;
23 private draining = false;
24 private inbox: Array<{ cmd: Command; traceparent?: string }> = [];
27 private handled = new Map<string, AckStatus>();
28 wanUp = true;
```

- **Beginner:** what each gateway keeps: a list of messages waiting to be sent (`outbox`), a counter for message ids, a flag saying whether it's currently sending, commands waiting for the network to come back (`inbox`), the commands it has already handled, and whether the store's internet (WAN) is up.
- **Staff:** the outbox here is an in-memory array; on real hardware it's **SQLite on disk**, so a power cut doesn't lose readings. The pattern is the same as the cloud's transactional outbox: **write locally first, send later, delete only after confirmation.** In production you'd also cap its size (disk is finite) and decide what to drop first when it's full: old meter readings before freezer temperatures.

## Producing readings (lines 39–51)

```ts
39 tick(now: number) {
40   for (const d of this.devices) {
41     const reading = d.step(now);
42     if (!reading) continue;
43     const seq = ++this.seq;
44     const body = { ...reading, eventId: `${this.storeId}:${seq}` };
48     this.outbox.push({ seq, kind: "telemetry", deviceId: d.profile.deviceId, payload, ts: now });
49   }
50   void this.drain();
```

- **Beginner:** every 2 seconds, ask each device for a reading, give it a unique id (`store-007:512`), put it in the outbox, and start sending.
- **Staff:**
  - **The `eventId` is the foundation of exactly-once.** It's created *once*, at the source, and travels with the reading through every retry. Every deduplication downstream (the normaliser cache, the database's `ON CONFLICT`) depends on it. An id generated later (in the cloud) would be different on each retry and couldn't detect duplicates.
  - `store:sequence` is unique as long as the sequence survives restarts. On real hardware it's persisted with the outbox, or you'd use a UUID.
  - The reading's timestamp `now` is the **device's time** (event time), not the time it reaches the cloud. That's what makes late data after an outage correct (chapter 7).
  - `void this.drain()` starts sending without waiting. `drain` handles its own errors, so the `void` is safe here.

## Receiving a command (lines 53–62)

```ts
53 setWan(up: boolean) {
54   this.wanUp = up;
55   if (up) { this.flushInbox(); void this.drain(); }
56 }
58 receiveCommand(cmd: Command, traceparent?: string) {
59   this.inbox.push({ cmd, traceparent });
60   if (this.wanUp) this.flushInbox();
61 }
```

- **Beginner:** when a command arrives, keep it. If the store is online, handle it now; otherwise handle it when the internet comes back.
- **Staff:** this simulates MQTT **QoS 1 with a persistent session**: the broker keeps messages for an offline client and delivers them on reconnect. That's exactly why commands need an **expiry**: a command can arrive hours after it was sent.

## Handling a command (lines 64–77)

```ts
66 for (const { cmd, traceparent } of this.inbox.splice(0)) {
67   const device = this.devices.find(d => d.profile.deviceId === cmd.deviceId);
69   const status: AckStatus = this.handled.get(cmd.commandId)
70     ?? (!device ? "REJECTED" : now > cmd.expiresAt ? "EXPIRED" : device.apply(cmd) ? "APPLIED" : "REJECTED");
71   this.handled.set(cmd.commandId, status);
72   if (this.handled.size > 10_000) this.handled.delete(this.handled.keys().next().value!);
74   this.outbox.push({ seq: ++this.seq, kind: "ack", ack: { commandId: cmd.commandId, deviceId: cmd.deviceId, status, ts: now }, traceparent });
```

- **Beginner:** for each waiting command: if we've seen this command before, reuse the old answer. Otherwise: unknown device → REJECTED; too late → EXPIRED; else run it → APPLIED (or REJECTED if the device can't do it). Then queue the answer (the "ack") to send back.
- **Staff:**
  - `splice(0)` takes **all** waiting commands and empties the list in one step, so a command arriving mid-loop isn't lost or handled twice.
  - **Expiry is checked here, at the device, not in the cloud.** The cloud sent the command on time; only the device knows *when it actually arrived*. A DEFROST queued during a 4-hour outage must not run at 2 PM in a busy store. The chaos test showed it working: a command stuck during an outage was finally delivered and correctly acked `EXPIRED`.
  - **Fixed while writing this chapter (lines 69–72):** commands arrive **at least once**, since the cloud's outbox relay can resend after a failure (chapter 5). The original code ran the command again on a duplicate. A second DEFROST is merely wasteful; a second "dispense" or "charge" command would be a real incident. Now the gateway remembers recent command ids and re-acks a duplicate **with the original status, without running it again**. That's idempotency at the consumer, the same principle as `ON CONFLICT DO NOTHING` in the database. The memory is bounded (the oldest of 10,000 entries is evicted), because unbounded maps on a device are a slow memory leak.
  - **The ack goes through the same outbox as telemetry**, so if the WAN drops right after the command runs, the ack isn't lost; it's sent when the WAN returns.
  - `traceparent` is copied onto the ack, so one trace covers click → command → device → ack.

## Sending: the drain loop (lines 79–102)

```ts
79 private async drain() {
80   if (this.draining) return;
81   this.draining = true;
```

- **Beginner:** if we're already sending, don't start a second sender.
- **Staff:** `tick()` calls `drain()` every 2 seconds, but one drain can take longer (a slow Kafka, a big backlog). Without this flag, several loops would run at once and send the same rows in parallel. It's a simple **mutex**, safe because JavaScript runs one callback at a time: checking and setting the flag can't be interrupted in between.

```ts
84   while (this.wanUp && this.outbox.length > 0) {
87     const chunk = this.outbox.slice(0, 500);
89     await Promise.all(chunk.map(row => this.send(row)));
92     if (dupes.length) await Promise.all(dupes.map(row => this.send(row)));
97     this.outbox.splice(0, chunk.length);
```

- **Beginner:** while online and there's something to send: take up to 500 rows, send them all, wait until all are confirmed, then remove them from the outbox.
- **Staff:**
  - **Fixed while writing this chapter.** The original sent **one row, waited for Kafka, then sent the next**. The bridge batches for up to 10 ms, so each row cost a full round trip: about 100 rows per second per store. After a 4-hour outage (about 57,600 queued rows for 8 devices), recovery would take about 10 minutes. Now 500 rows go at once, the bridge packs them into one or two Kafka requests, and the backlog clears in seconds.
  - **Order is preserved:** `chunk.map` calls `send` for every row synchronously, in order, so they enter the bridge's batcher in order and land in Kafka in order per device. A test checks this.
  - **Delete only after every row in the chunk is confirmed** (line 97). If one row fails, the whole chunk is retried, so some rows go twice. That's fine because of the `eventId`.
  - Line 92 is the **simulated crash**: a few rows are sent twice, as if the gateway died after sending but before deleting. It exists to prove the dedupe works end to end.

```ts
93   } catch {
94     await new Promise(r => setTimeout(r, 1_000)); // keep the rows, retry later
95     continue;
96   }
99 } finally {
100  this.draining = false;
```

- **Beginner:** if sending fails, keep the rows, wait a second, and try again. When finished, clear the "sending" flag.
- **Staff:** `finally` guarantees the flag is reset even on an unexpected error. Otherwise the gateway would think it's always draining and never send again: a "stuck" bug that's hard to see because nothing crashes.

## The bridge: the delivery boundary (`bridge.ts`)

```ts
27 this.raw = new Batcher<RawRecord>({
28   maxSize: 500, maxWaitMs: 10, maxPending: 20_000,
29   flush: items => this.bus.publish(TOPICS.telemetryRaw.name, items),
30   onFlush: (n, ms) => { batchSize.observe(n); batchMs.observe(ms / 1000); },
31 });
```

- **Beginner:** collect readings from all gateways for up to 10 ms (or until there are 500), then send them to Kafka in one request.
- **Staff:** **group commit**. Hundreds of gateways call `telemetry()` at the same moment; one Kafka request carries them all, and each caller still waits for its own confirmation. This adds at most 10 ms of latency in exchange for far fewer requests. `maxPending: 20_000` is **backpressure**: if Kafka is slow and 20,000 readings are waiting, new callers wait too, instead of memory growing without limit. The two histograms show the batch sizes and flush latency, which tell you whether the 10 ms window is well tuned.

```ts
36 telemetry(storeId: string, deviceId: string, payload: string, deviceTs: number) {
37   return this.raw.add({
38     key: deviceId,
39     value: payload,          // raw bytes, untouched
40     timestamp: deviceTs,     // device time becomes the record timestamp (event time)
41     headers: { storeId, mqttTopic: `stores/${storeId}/devices/${deviceId}/telemetry` },
42   });
```

- **Beginner:** wrap one reading for Kafka: the device id as the key, the raw text as the value, the device's time as the timestamp, and some labels.
- **Staff:** four deliberate choices:
  1. **Key = device id**, so all of one device's readings go to one partition, in order. A store-id key would put a whole store on one partition (a hot spot).
  2. **The raw payload, untouched.** The bridge doesn't parse or validate. If the normaliser has a bug, you fix it and **replay** `telemetry.raw` from Kafka; nothing was lost or altered. If the bridge parsed and dropped "bad" data, a parser bug would destroy data permanently.
  3. **The record timestamp is the device's time**, so time-based tools (Kafka Streams windows, retention by time) see event time.
  4. The returned promise resolves **only when Kafka has the record**. In a real MQTT bridge, that's the moment you send the PUBACK back to the device. **Never acknowledge before the next system has the data.**

```ts
50 async start() {
51   await this.bus.subscribe<Command>(TOPICS.commands.name, "bridge-commands", m => {
52     if (m.value) this.gateways.get(m.value.storeId)?.receiveCommand(m.value, m.headers.traceparent);
53   });
```

- **Beginner:** listen for commands in Kafka and hand each one to its store's gateway.
- **Staff:** the command's `storeId` was resolved by the command API when it was saved, so routing here needs no lookup. The Kafka message's `traceparent` header (written into the outbox row by the command API) is passed along, so the trace survives Kafka. `?.` means a command for an unknown store is silently ignored. In production you'd count those in a metric, because "commands that went nowhere" is exactly what you want to know about.

## What a staff engineer would add

| Missing | Why |
|---|---|
| Persistent outbox and sequence (SQLite) | A power cut must not lose readings or reuse event ids |
| Outbox size cap with a drop policy | Disk is finite; drop meter readings before freezer temperatures |
| Device authentication (mTLS certificates at the MQTT broker) | Today any process could pretend to be a store |
| A metric for commands to unknown stores | Silent drops are invisible otherwise |
| Persistent `handled` command ids | A gateway reboot would forget them and could re-run a redelivered command |
