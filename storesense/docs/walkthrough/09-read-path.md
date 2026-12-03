# 9. Read path: back to the browser

File: `src/services/query-api/service.ts` (plus `readModel.ts`)

The command was saved, published, run by the freezer and acked. The health service published new state. Now the query API shows all of it on the screen: once a second over Server-Sent Events, and on demand for charts, history and exports.

This is the **read side of CQRS**: a separate service, with data shaped for screens, that can be rebuilt from Kafka at any time.

**Two bugs were fixed while writing this chapter:** overlapping timer ticks (lines 82–98) and a client typo causing a 500 (lines 101–109).

## Building the read model (lines 27–29)

```ts
27 const model = new ReadModel(bus, rt.viewGroup, log);
28 rt.lifecycle.addReadinessCheck("read-model", () => model.loaded);
29 await model.start();
```

- **Beginner:** build an in-memory picture of the whole system (devices, states, alerts, predictions, commands) by reading Kafka topics from the beginning. Don't accept traffic until it's loaded.
- **Staff:**
  - This service **has no database of its own** for current state. It's a **projection** of Kafka topics, rebuilt on every start. Lose it and you lose nothing: start a new one and it replays. That's the practical payoff of keeping the topics as the source of events.
  - **Readiness gates traffic:** while the model is half-loaded, the dashboard would show wrong numbers, so `/readyz` returns 503 and the load balancer waits. Measured: a restart was serving again in about 6 seconds.
  - **Trade-off:** startup time grows with topic size. At scale you'd snapshot the view to disk or a cache and replay only the tail.

## A dependency that's allowed to fail (lines 33–48)

```ts
33 const edgeBreaker = new CircuitBreaker("edge", { minCalls: 3, windowSize: 6, openMs: 10_000 });
38 const refreshEdge = async () => {
40   edgeStatus = await edgeBreaker.exec(() => withTimeout(async signal => {
41     const r = await fetch(`${rt.cfg.EDGE_URL}/edge/status`, { signal });
...
     }, 500));
   } catch { /* keep the last good value */ }
```

- **Beginner:** ask the edge service for store network status, but give up after half a second, and if it keeps failing, stop asking for 10 seconds. On failure, keep showing the last known value.
- **Staff:** **graceful degradation.** WAN status is nice to have, not critical. A dead edge service must not slow down or break the dashboard. Three layers: a short timeout (500 ms), a circuit breaker (stop calling a dead service), and a fallback (the last good value). Decide **per dependency** whether it's critical (fail the request) or optional (degrade). That decision is a staff-level design skill.

## Server-Sent Events fan-out (lines 80–110)

```ts
80 const clients = new Set<ServerResponse>();
81 rt.metrics.gauge("sse_clients", "Connected dashboard streams", g => g.set(clients.size));
```

- **Beginner:** keep a list of every browser connected to the live stream.
- **Staff:** a `Set` gives O(1) add and delete. The gauge shows how many dashboards are open: it matters for capacity, since each one is an open connection.

```ts
85 let sampling = false;
86 const tick = setInterval(async () => {
87   if (!sampling) {
88     sampling = true;
89     try { await Promise.all([metrics.sample(), refreshEdge()]); } catch (err) { ... }
90     finally { sampling = false; }
91   }
```

- **Beginner:** once a second, refresh the pipeline numbers and the store status. If the previous refresh is still running, skip it this time.
- **Staff:** **fixed while writing this chapter.** `setInterval` doesn't wait for an `async` callback to finish. On real Kafka, `metrics.sample()` makes about 20 admin requests (topic offsets plus every consumer group's offsets). If Kafka is slow and a sample takes more than a second, ticks **overlap**: more concurrent requests make Kafka slower, which causes more overlap. That's a feedback loop that hits precisely when you need the dashboard most. The `sampling` flag skips a tick instead. Alternative: a `setTimeout` chain that schedules the next run only after the current one finishes. **Every `setInterval(async …)` deserves this question: what if it takes longer than the interval?**

```ts
92 if (!clients.size) return;
93 const frame = `event: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`;
94 for (const c of clients) {
95   if (c.writableLength > 1_000_000) { log.warn("dropping slow SSE client"); c.destroy(); clients.delete(c); continue; }
96   c.write(frame);
97 }
```

- **Beginner:** if nobody is watching, do nothing. Otherwise build the snapshot **once**, and send the same text to every browser. Disconnect any browser that has fallen more than 1 MB behind.
- **Staff:**
  - **Serialise once, write N times.** Building the snapshot per client would cost N × `JSON.stringify` per second.
  - **The SSE wire format** is plain text: `event: <name>`, `data: <payload>`, then a blank line. That's why the frame ends with `\n\n`.
  - **Backpressure per client (line 95).** `res.write` never blocks: if a browser is slow (bad Wi-Fi, a sleeping laptop), Node buffers the data **in this process's memory**. One stuck client receiving 50 KB a second would use gigabytes in a day. `writableLength` shows how much is buffered; past 1 MB, the client is dropped. `EventSource` reconnects automatically and gets a fresh snapshot, so the user barely notices.

```ts
106 res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive", "x-accel-buffering": "no" });
107 res.write(`retry: 2000\nevent: snapshot\ndata: ${JSON.stringify(snapshot())}\n\n`);
108 clients.add(res);
109 req.raw.on("close", () => clients.delete(res));
```

- **Beginner:** answer with an event stream, send the current snapshot straight away, add this browser to the list, and remove it when it disconnects.
- **Staff:**
  - `x-accel-buffering: no` stops NGINX from buffering the stream; without it, events arrive in delayed bursts. `cache-control: no-cache` stops proxies caching it.
  - `retry: 2000` tells the browser to wait 2 seconds before reconnecting.
  - **Sending the first snapshot immediately** means the screen fills on connect, not up to a second later.
  - **Removing on `close` is essential.** Writing to a closed socket fails, and keeping dead responses in the `Set` is a memory leak.
  - The handler returns but the response stays open. That's fine: the HTTP framework only closes it if the handler throws.

## Validated time parameters (lines 101–109)

```ts
const parseTime = (v: string | null, fallback: number) => {
  if (!v) return fallback;
  const t = Number.isFinite(Number(v)) ? Number(v) : Date.parse(v);
  if (!Number.isFinite(t)) throw new HttpError(400, "bad_time", `not a timestamp: ${v.slice(0, 40)}`);
  return t;
};
```

- **Beginner:** accept a time as milliseconds or as an ISO date string; reject anything else with "bad request".
- **Staff:** **fixed while writing this chapter.** `?from=garbage` gave `NaN`; it reached Postgres as "Invalid Date", and the client got a **500**. That's the fourth instance of the same bug class found in this walkthrough (malformed URL, `If-Match`, non-UUID id, bad time). **Every value parsed from a request needs validation before it reaches the database.** The value echoed in the error is truncated to 40 characters, so a huge malicious input isn't reflected back.

## Choosing the data resolution (lines 136–146)

```ts
138 if (RANGES[range]! <= 3_600_000) {
139   const page = await repos.telemetry.history(req.params.id!, { from, to: to + 60_000, limit: 2_000 });
140   return sendJson(res, 200, { resolution: "raw", points: page.points.reverse() });
141 }
142 const bucketMinutes = Math.max(1, Math.round(RANGES[range]! / 60_000 / 300));
143 const points = await repos.telemetry.rollups(req.params.id!, { from, to, bucketMinutes });
```

- **Beginner:** for an hour or less, send raw readings. For longer ranges, send pre-computed averages, sized so the chart gets about 300 points.
- **Staff:**
  - **Match the data to the screen.** A chart is about 600 pixels wide; sending 300,000 raw points for a week wastes bandwidth, database time and browser memory, and you can't see the difference. Bucket size = range ÷ 300 keeps every chart at about 300 points.
  - The rollup table (built by the sink in chapter 8) makes a 7-day chart cost the same as a 15-minute one.
  - `.reverse()`: the history query returns newest first (for pagination), and charts want oldest first.
  - `to + 60_000` allows for small clock differences between devices and the server: a reading stamped slightly "in the future" isn't cut off.

## Streaming CSV export (lines 148–160)

```ts
150 res.writeHead(200, { "content-type": "text/csv; charset=utf-8", "content-disposition": `attachment; filename="${req.params.id}.csv"` });
153 for await (const chunk of repos.telemetry.exportRows(req.params.id!, { from, to, chunk: 2_000 })) {
154   if (req.signal.aborted) break;
156   rows += chunk.length;
157   if (!res.write(text)) await Promise.race([once(res, "drain"), once(res, "close")]);
158 }
159 res.end();
```

- **Beginner:** start the download, then read 2,000 rows at a time from the database and write them to the browser. If the browser can't keep up, wait. If the browser leaves, stop.
- **Staff:** **end-to-end backpressure**, the full chain:
  1. `res.write` returns `false` when the socket's buffer is full;
  2. the loop waits for `drain` (the browser caught up) or `close` (it left);
  3. while waiting, it doesn't ask the generator for the next chunk;
  4. so the database cursor isn't read either (chapter 8).

  Memory stays constant whether the export is 1,000 rows or 100 million. `for await … break` triggers the generator's `finally`, which closes the cursor and returns the connection. `Content-Disposition: attachment` makes the browser download instead of displaying. Staff nit: the device id goes into a header unescaped; it's safe here because ids are validated device names, but in general you must escape or encode values put into headers.

## Cached aggregates (lines 162–169)

```ts
168 const data = await statsCache.getOrLoad(key, () => repos.telemetry.storeStats(req.params.id!, { from: to - RANGES[range]!, to }));
169 sendJson(res, 200, { ... }, { "cache-control": "max-age=10", "x-cache": hit ? "HIT" : "MISS" });
```

- **Beginner:** keep store statistics in memory for 10 seconds, so many dashboards asking for the same thing cause one database query.
- **Staff:**
  - `getOrLoad` combines **cache-aside** with **single-flight**: when the entry expires, 100 concurrent requests trigger **one** database query, not 100 (no cache stampede).
  - `Cache-Control: max-age=10` lets browsers and CDNs cache too: caching at two layers.
  - `x-cache: HIT|MISS` makes cache behaviour visible when debugging.
  - **The cache is bounded (1,000 entries)**, but the key includes a store id from the URL. Random store ids always miss and always hit the database (a cache-busting attack). The gateway's rate limit helps; validating the store id against the registry first would close the gap.
  - The cache is **per instance**: three query-api replicas = three caches, each up to 10 s stale. For shared caching you'd use Redis, and accept the extra network hop.

---

That's the round trip: click → gateway → command API → outbox → Kafka → store → ack → health → query API → your screen. Every step was designed to survive a crash at any line, and the chaos tests in `scripts/chaos.sh` prove it.
