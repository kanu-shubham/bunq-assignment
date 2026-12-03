# 7. Stream processing: normaliser and health

Files:
- `src/services/normaliser/normaliser.ts`: raw → clean, in batches
- `src/services/health/healthLogic.ts`: the per-device state machine (pure logic)
- `src/services/health/service.ts`: wiring: bootstrap, restore, consume, timer

While the Defrost command travels, every device keeps sending readings. This chapter turns raw device messages into trusted data, and trusted data into alerts.

**Three issues were fixed while writing this chapter:** a device could impersonate another device (normaliser lines 67–76), alerts got new random ids on redelivery (health line 100), and a late reading could leave `device.state` inconsistent (health lines 49–59).

---

## Part A: the normaliser

### A pure function first (lines 10–27)

```ts
10 export function normalise(raw: unknown):
11   | { ok: true; reading: CleanReading }
12   | { ok: false; reason: string } {
13   const parsed = RawReading.safeParse(raw);
14   if (!parsed.success) {
15     const reason = parsed.error.issues.map(i => `${i.path.join(".") || "payload"}: ${i.message}`).join("; ");
16     return { ok: false, reason: reason.slice(0, 500) };
17   }
19   const tempC = r.tempC ?? (r.tempF !== undefined ? round2((r.tempF - 32) * 5 / 9) : null);
```

- **Beginner:** check one raw reading against the rules. If it's bad, return the reason. If it's good, convert Fahrenheit to Celsius and return a clean reading.
- **Staff:**
  - **Pure function, no I/O:** easy to unit-test with plain values, no Kafka and no mocks. Keep business logic pure and push I/O to the edges ("functional core, imperative shell").
  - **The return type is a discriminated union** (`ok: true | false`). TypeScript forces callers to check `ok` before touching `reading`. That's errors as values: an expected failure (a bad payload) isn't an exception.
  - `safeParse` doesn't throw; the rules (ranges like −60…80 °C, "not both tempC and tempF") live in the `RawReading` schema in `src/domain/types.ts`. Ranges are **business rules** ("a freezer can't read +200 °C"), versioned with the code.
  - The reason is capped at 500 characters: a huge malicious payload shouldn't produce a huge DLQ record.
  - **Normalise once, at the boundary.** After this point every service sees Celsius. Old firmware that reports Fahrenheit is handled in exactly one place.

### Batch in, batch out (lines 56–92)

```ts
57 await this.bus.subscribeBatch<unknown>(TOPICS.telemetryRaw.name, "normaliser", batch => this.handleBatch(batch), { maxBatch: 500 });
```

- **Beginner:** read raw readings from Kafka up to 500 at a time.
- **Staff:** batching on both sides: 500 messages in → one publish to `telemetry.clean` + one to the DLQ out. One-at-a-time would mean 500 round trips to Kafka. The consumer group `normaliser` means you can run several normaliser processes; Kafka splits the 24 partitions between them.

```ts
66 const tp: Record<string, string> = m.headers.traceparent ? { traceparent: m.headers.traceparent } : {};
67 let result = normalise(parse(m.value));
71 if (result.ok && m.key && result.reading.deviceId !== m.key) {
72   result = { ok: false, reason: `deviceId ${result.reading.deviceId} does not match authenticated sender ${m.key}` };
73 }
```

- **Beginner:** keep each message's trace header. Normalise the reading. Then check that the device the reading claims to come from is the device that actually sent it.
- **Staff:** **fixed while writing this chapter: a trust-boundary bug.** Two different ids arrive with each message:
  - `m.key`: set by the bridge from the **MQTT topic** (`stores/<store>/devices/<device>/…`). The broker authenticated the device before allowing it to publish there. This identity is **trustworthy**.
  - `r.deviceId`: a field **inside the payload**. This is only the device's *claim*.

  The original code trusted the payload. A compromised or misconfigured device could send readings "for" another store's freezer and trigger false alarms, or reuse another device's `eventId` so real readings got dropped as duplicates. Now a mismatch goes to the dead-letter queue. **General rule: identity comes from the authenticated transport (a TLS certificate, a verified JWT, the broker), never from the request body.** The same mistake in web APIs is trusting `userId` from a JSON body instead of from the session token.

```ts
74 if (!result.ok) {
75   const payload = typeof m.value === "string" ? m.value : JSON.stringify(m.value);
76   dlq.push({ key: m.key, value: { deviceId: m.key, reason: result.reason, payload: String(payload).slice(0, 300), ts: Date.now() }, headers: { ...tp, "dlq.reason": result.reason } });
77   this.counter.inc({ result: "dlq" });
78   continue;
```

- **Beginner:** bad readings go to a "dead-letter queue" with the reason, and processing continues with the next message.
- **Staff:** the DLQ turns a **poison pill** (a message that would fail forever) into data you can inspect. Without it, you have two bad options: crash and retry forever (the partition is blocked), or drop silently (data loss nobody notices). The DLQ record keeps the reason, a truncated payload and the trace, enough to debug a bad firmware rollout. Keep the DLQ **separate from transient errors**: if Kafka is down, the batch must be retried, not dead-lettered.

```ts
81 if (this.seen.has(r.eventId) || batchIds.has(r.eventId)) { this.counter.inc({ result: "duplicate" }); continue; }
82 batchIds.add(r.eventId);
83 clean.push({ key: r.deviceId, value: r, timestamp: r.ts, headers: tp });
```

- **Beginner:** skip readings we've already seen (by `eventId`), both from earlier batches and earlier in this batch.
- **Staff:** `seen` is a **bounded LRU** of 500,000 ids. That's best-effort deduplication: it's lost on restart, and it only covers recent events. That's fine, because the **database sink is idempotent anyway** (chapter 8). This cache just saves work and Kafka traffic. The chaos test proved the split: after `kill -9`, 3 duplicates got past the empty cache, and the sink absorbed them. The output key is the device id (same partitioning as the input), and the timestamp stays the device's time.

```ts
86 await Promise.all([
87   clean.length ? this.bus.publish(TOPICS.telemetryClean.name, clean) : undefined,
88   dlq.length ? this.bus.publish(TOPICS.telemetryDlq.name, dlq) : undefined,
89 ]);
92 for (const id of batchIds) this.seen.add(id);
```

- **Beginner:** send the clean readings and the rejected ones at the same time. Only after both succeed, remember the ids as "seen".
- **Staff:**
  - The two publishes run **in parallel** (`Promise.all`), so batch latency is the slower one, not the sum.
  - The handler returns only after both succeed, so the input offsets are committed **after** the output exists: at-least-once.
  - If the DLQ publish fails after the clean one succeeded, the whole batch is retried and the clean readings go out again. The `eventId` makes that harmless downstream.
  - **Line 92 is a bug fix from the build.** The first version added ids to `seen` *before* publishing. If the publish failed, the retry found every id already "seen" and **dropped the whole batch as duplicates: silent data loss**, triggered precisely by the retry meant to prevent it. Rule: **record "done" only after it's done.** There's a regression test for it.

---

## Part B: the health state machine

### State per device (`healthLogic.ts` lines 41–47)

```ts
43 let h = this.store.get(r.deviceId);
44 if (!h) {
45   h = { deviceId: r.deviceId, storeId: r.storeId, lastTs: 0, lastSeenWallMs: wallNow, breachStart: null, alerted: false, offline: false, last: null };
46   this.store.set(r.deviceId, h);
```

- **Beginner:** look up what we remember about this device; if it's new, start with an empty record.
- **Staff:** this `Map` is a **state store**, the core idea of stateful stream processing (Kafka Streams, Flink). Two different clocks live in it:
  - `lastTs`, `breachStart`: **event time**, from the device's own timestamps.
  - `lastSeenWallMs`: **processing time**, this server's clock.

  Knowing which question needs which clock is the key insight of this file.

### Coming back online (lines 49–59)

```ts
49 const wasOffline = h.offline;
50 if (h.offline) {
51   h.offline = false;
52   alerts.push(alert(h, "BACK_ONLINE", r.ts, "Reporting again"));
53 }
54 h.lastSeenWallMs = wallNow;
59 if (r.ts < h.lastTs) return { alerts, state: wasOffline ? toState(h, profile) : null };
```

- **Beginner:** if the device was marked offline, it's back: send a "back online" alert. Remember we heard from it now. If this reading is *older* than one we already processed, don't use it for the temperature logic.
- **Staff:**
  - **Out-of-order data is normal** in distributed systems: retries, multiple paths, a store's backlog arriving after newer data. Old readings must not move the state *backwards*. Line 59 ignores them for the breach logic (they're still stored in Postgres by a different consumer).
  - **Fixed while writing this chapter:** the original returned `state: null` here, even when the device had just come back online. The result: a `BACK_ONLINE` alert, while the compacted `device.state` topic (which the dashboard and the restore logic read) still said `OFFLINE`. Two outputs that must agree, didn't. Now the state is published whenever it changed. **When one input produces several outputs, check that every early `return` keeps them consistent.**

### Breach detection (lines 61–72)

```ts
61 const max = profile?.maxTempC ?? null;
62 const breach = max !== null && r.tempC !== null && r.tempC > max;
63 if (breach && h.breachStart === null) h.breachStart = r.ts;
64 if (breach && !h.alerted && h.breachStart !== null && r.ts - h.breachStart >= this.cfg.breachForMs) {
65   alerts.push(alert(h, "TEMP_BREACH", r.ts, `...`));
66   h.alerted = true;
67 }
68 if (!breach && h.breachStart !== null) {
69   if (h.alerted) alerts.push(alert(h, "TEMP_RESOLVED", r.ts, `...`));
70   h.breachStart = null;
71   h.alerted = false;
72 }
```

- **Beginner:** is the temperature above the limit? If so, remember when that started. If it has stayed above the limit long enough (20 s in the demo, 10 minutes in production), send ONE breach alert. When it comes back down, send a "resolved" alert (only if we had alerted) and reset.
- **Staff:** three design decisions:
  1. **A duration threshold, not an instant one.** A door opened for 30 seconds warms a fridge briefly; alerting on every spike would bury the operations team in noise until they ignore all alerts (alert fatigue). Test: *a short spike that recovers never alerts*.
  2. **Event time, not wall-clock time.** `r.ts - h.breachStart` uses the device's timestamps. After a 4-hour store outage, a backlog arrives in one burst; with wall-clock time, a 20-minute breach would look like 1 second and never alert. With event time it's measured correctly. Test: *breach is measured in event time, so late data after an outage still alerts*.
  3. **Once per episode, with an explicit resolve.** `alerted` prevents repeating the alert every 2 seconds; `TEMP_RESOLVED` closes the incident automatically. Tools like PagerDuty need both ends of the episode.

  `profile?.maxTempC ?? null`: the threshold comes from the registry (CDC from Postgres). Energy meters have no threshold (`null`), so they never breach.

### Silence detection: the punctuator (lines 80–92)

```ts
80 checkSilent(wallNow: number, profiles: ...): Emit[] {
82   for (const h of this.store.values()) {
83     if (!h.offline && wallNow - h.lastSeenWallMs > this.cfg.offlineAfterMs) {
84       h.offline = true;
```

- **Beginner:** every 2 seconds, look at every device; if we haven't heard from one for 10 seconds, mark it offline and send an alert.
- **Staff:** **a missing message has no timestamp.** You can't detect silence by processing events, because there's no event. So this runs on a **timer**, using **wall-clock time** (Kafka Streams calls this a wall-clock punctuator). That's the other half of the two-clocks lesson. It scans every device each time (O(n)): fine for 100,000 devices every few seconds; for millions you'd use a timer wheel or a priority queue ordered by deadline.

### Deterministic alert ids (lines 100–102)

```ts
100 function alert(h: DeviceHealth, type: AlertType, ts: number, detail: string): Alert {
101   return { alertId: `${h.deviceId}:${type}:${ts}`, deviceId: h.deviceId, storeId: h.storeId, type, ts, detail };
```

- **Beginner:** each alert gets an id built from the device, the alert type and the time.
- **Staff:** **fixed while writing this chapter.** The original used `randomUUID()`. After a crash, Kafka redelivers readings the processor already handled, and the same breach alert was emitted again **with a different id**. A pager or ticketing system downstream couldn't recognise the duplicate, so on-call could be paged twice for one incident. With a deterministic id, reprocessing the same input produces the **same output id**, and consumers can deduplicate. Test: *reprocessing the same readings yields the same alert ids*. **General rule: in an at-least-once pipeline, derive output ids from input ids; never generate random ones per attempt.** (`OFFLINE` alerts use wall-clock time; they come from the timer, not from redelivered input, so that's acceptable.)

---

## Part C: wiring it up (`src/services/health/service.ts`)

The order of startup steps is the whole point of this file:

```ts
33 const registry = new RegistryView(bus, rt.viewGroup("health-registry"), log);
35 await registry.start();
37 const restored = await restoreState(bus, logic, rt.viewGroup("health-restore"), rt);
```

- **Beginner:** first load every device's settings, then restore what we knew about each device before the restart, and only then start reading telemetry.
- **Staff:**
  - **Step 1, bootstrap the table before the stream.** `registry.start()` doesn't return until the view has read the `device.registry` topic up to its end. Otherwise early readings would find no threshold and skip breach detection silently. Kafka Streams does this automatically for a GlobalKTable; with plain consumers you must do it yourself.
  - **Step 2, restore state from a changelog.** `device.state` is a compacted topic: the latest state of every device. Reading it back on startup means a restart doesn't forget a breach in progress, so it neither re-alerts nor misses the resolve. This is how Kafka Streams state stores recover (from changelog topics).
  - `rt.viewGroup(...)` gives a consumer group that is new for every process start, so these views always read from the beginning.

```ts
53 if (!profile) { unknown.inc(); return; }
```

- **Beginner:** ignore readings from devices that aren't registered, but count them.
- **Staff:** because the registry is fully loaded (step 1), "not found" really means "unknown device". Before this line existed, a load test with 20,000 unregistered fake devices produced **23,465 false alerts** when they went silent. The metric makes the ignored readings visible instead of silent.

```ts
60 const lag = await lagOf(bus, sub);
61 if (lag > 1_000) { log.debug("skipping offline check while catching up", { lag }); return; }
62 for (const e of logic.checkSilent(Date.now(), id => registry.get(id))) await emit(e);
```

- **Beginner:** before marking devices offline, check that we're not behind on reading telemetry. If we are, skip this check.
- **Staff:** after a restart or an outage, the consumer may be minutes behind. A device's latest reading is sitting in Kafka, unread, so "haven't heard from it" means **"we're behind"**, not "it's silent". Without this check, every restart would flood the team with OFFLINE alerts for the whole fleet. **Consumer lag isn't only an ops metric: here it's an input to business logic.**

**Scaling caveat (honest):** health runs as **one instance**. With several, Kafka would split the partitions, but each instance's timer would also scan devices it no longer owns after a rebalance. Kafka Streams solves this with state stores owned per partition. The fix here would be: track assigned partitions and only check devices in them, or move this service to Kafka Streams or Flink.
