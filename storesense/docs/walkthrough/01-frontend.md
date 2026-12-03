# 1. Frontend: `public/index.html` and `public/app.js`

No framework, no build step: plain HTML, CSS and JavaScript. That's deliberate for learning: you see what React, Vue or Svelte do *for* you. The patterns (state, render, events, fetch, streaming) are the same in every framework.

## The HTML skeleton (`public/index.html`)

```html
 1  <!doctype html>
 2  <html lang="en">
 4    <meta charset="utf-8" />
 5    <meta name="viewport" content="width=device-width, initial-scale=1" />
 7    <link rel="stylesheet" href="/styles.css" />
```

- **Beginner:** line 1 tells the browser to use modern standards mode. `lang="en"` says the page is English. `charset` makes characters like `°` show correctly. The `viewport` line makes the page fit phone screens instead of showing a zoomed-out desktop page.
- **Staff:** without `<!doctype html>` browsers use "quirks mode" and CSS behaves differently. `lang` matters for screen readers and translation. The stylesheet is a separate file so the browser can cache it; the gateway serves it with an `ETag`, so a reload costs a `304 Not Modified`, not the whole file.

```html
19  <span class="pill" id="bus-pill">bus: …</span>
20  <span class="conn" id="conn"><span class="dot"></span><span id="conn-label">Connecting</span></span>
26  <section class="kpis" id="kpis" aria-label="Key metrics"></section>
34  <div class="stores" id="stores"></div>
38  <ol class="alerts" id="alerts" aria-live="polite"></ol>
```

- **Beginner:** these are empty boxes with `id`s. JavaScript fills them in later.
- **Staff:** the HTML is a static shell and the data arrives over the network. That's the same split as a React app's `<div id="root">`. `aria-live="polite"` makes screen readers announce new alerts without interrupting. Accessibility is part of "senior frontend", and interviewers notice.

At the bottom of the file:

```html
<script src="/app.js" type="module"></script>
```

- **Beginner:** load and run the JavaScript.
- **Staff:** `type="module"` means strict mode, its own scope (no accidental globals), and **deferred** execution: it runs after the HTML is parsed, so `document.querySelector("#kpis")` finds the element. That's why there's no `DOMContentLoaded` handler.

## Helpers (`public/app.js` lines 1–21)

```js
2  const $ = (s) => document.querySelector(s);
```

- **Beginner:** a short name for "find the first element matching this CSS selector".
- **Staff:** a jQuery-style shorthand. Fine for a small app. In a bigger one, components hold references to their own elements instead of querying the whole document.

```js
3  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
```

- **Beginner:** turns special characters into safe text. `<` becomes `&lt;`, so the browser shows `<` instead of treating it as HTML.
- **Staff:** **this is the XSS defence.** The app builds HTML from strings with `innerHTML`. Some of those strings come from outside: the dead-letter queue shows raw device payloads. Without `esc`, a payload containing `<img src=x onerror=...>` would run JavaScript in an operator's browser. Every value from the server goes through `esc` before `innerHTML`. Frameworks (React's JSX) escape by default; that's one of their biggest real benefits. `v ?? ""` turns `null`/`undefined` into an empty string.

```js
4  const fmtT = (v) => (v === null || v === undefined ? "–" : `${v.toFixed(1)} °C`);
5  const ago = (ts) => { ... };
10 const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });
```

- **Beginner:** formatting: a temperature with one decimal, "12s ago", a clock time.
- **Staff:** the server sends **raw numbers** (milliseconds since 1970, degrees as floats) and the client formats them. Never send pre-formatted strings from an API: the client knows the user's language, time zone and screen. `toLocaleTimeString([], …)` uses the browser's locale. `"–"` for missing values beats showing `null`.

```js
13 const STATUS = { OK: ["✓", "OK"], ..., OFFLINE: ["⌁", "Offline"], UNKNOWN: ["?", "Waiting"] };
17 const badge = (s) => { const [i, l] = STATUS[s] ?? STATUS.UNKNOWN; return `<span class="badge s-${esc(s)}">...`; };
```

- **Beginner:** a lookup table from status to icon and label, and a function that builds the little status badge.
- **Staff:** status is shown with **icon + text + colour**, never colour alone (about 1 in 12 men can't tell red from green). The `?? STATUS.UNKNOWN` fallback means an unexpected status from a newer backend version renders "Waiting" instead of crashing the page. That's **forward compatibility** on the client.

## State (line 23)

```js
23 const ui = { store: "", status: "", q: "", selected: null, snap: null, range: "15m" };
```

- **Beginner:** one object holding everything the screen depends on: the filters, the selected device, the latest data, the chart range.
- **Staff:** this is the core frontend idea behind React and Redux: **state → render**. Events change `ui`, then `render()` redraws from `ui`. The screen is a function of state, so you never have to remember which parts to update by hand. `snap` is *server* state (from the stream); the rest is *UI* state. Libraries like TanStack Query exist to manage server state separately: caching, refetching and staleness.

## Theme (lines 26–34)

```js
26 try { const t = localStorage.getItem("ss-theme"); if (t) document.documentElement.dataset.theme = t; } catch {}
```

- **Beginner:** if the user picked light or dark before, use it again.
- **Staff:** `localStorage` can **throw** (Safari private mode, blocked storage), hence `try/catch`. Storing a preference in the browser is fine; anything that must be shared or reliable belongs on the server. `dataset.theme` sets `data-theme="dark"` on `<html>`, and the CSS switches colours with variables: no JavaScript repaint needed.

## Live updates with Server-Sent Events (lines 37–45)

```js
37 function connect() {
38   const es = new EventSource("/api/stream");
39   es.addEventListener("snapshot", (e) => { ui.snap = JSON.parse(e.data); render(); setConn(true); });
40   es.onerror = () => setConn(false);
41 }
```

- **Beginner:** open a connection that stays open; every time the server sends a "snapshot" message, save it and redraw the screen.
- **Staff:**
  - **Why SSE and not WebSockets?** Data flows one way (server → browser). SSE is plain HTTP, so it passes proxies and load balancers, works with HTTP/2, and **reconnects automatically**: the browser retries on its own, and the server sets the retry delay (`retry: 2000` in `query-api`). WebSockets are for two-way, low-latency traffic (chat, games).
  - **Why not polling?** Polling every second costs a full request each time from every client, and data is up to a second stale. SSE pushes when data exists.
  - **Trade-off of this design:** it sends the **whole snapshot** every second, which is simple and self-healing (a missed message is fixed by the next one). At 10,000 devices you'd send **deltas** (only what changed) and paginate the device list.
  - `onerror` only updates the indicator; `EventSource` reconnects by itself.

## Render functions (lines 47–129)

```js
47 function render() {
48   const s = ui.snap;
50   renderKpis(s); renderStores(s); renderAlerts(s); renderDevices(s); renderPipeline(s);
55 }
```

- **Beginner:** redraw every part of the screen from the latest data.
- **Staff:** this replaces each section's `innerHTML` every second. That's simple and fast enough for ~100 rows. It has two costs, which are exactly what React's virtual DOM solves: it throws away DOM nodes (losing focus and text selection inside them), and it does work even when nothing changed. A next step would be to skip `render()` when the snapshot is identical, or update only changed rows.

```js
57 function sparkline(values) {
59   const w = 200, h = 28, max = Math.max(1, ...values);
60   const pts = values.map((v, i) => `${((i / (values.length - 1)) * w).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`).join(" ");
61   return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" ...><polyline points="${pts}" .../></svg>`;
```

- **Beginner:** draws the tiny line chart in the "Readings / s" tile. Each value becomes an x,y point; the points are joined into a line.
- **Staff:** x is spread evenly across the width; y is flipped (`h - …`) because SVG's y axis points **down**. `Math.max(1, …)` avoids dividing by zero when all values are 0. `vector-effect="non-scaling-stroke"` keeps the line 2 px thick even though the SVG is stretched. A chart library would do this for you, but knowing the coordinate maths is what lets you debug any chart.

```js
65 function renderKpis(s) {
67   const tiles = [
68     { label: "Devices online", value: `${k.online}<small> / ${k.devices}</small>`, ... },
72     { label: "Rejected to DLQ", value: k.dlq, foot: "bad payloads, see Pipeline below" },
75   $("#kpis").innerHTML = tiles.map((t) => `<div class="kpi...">...`).join("");
```

- **Beginner:** builds the six number tiles at the top from a list.
- **Staff:** data-driven UI: describe the tiles as data, then map them to HTML once. Adding a tile is one line. Line 72 is where the "undefined duplicates dropped" bug lived (see the [walkthrough README](README.md)). These values are numbers from our own API, so skipping `esc` here is safe; strings from outside always go through `esc`.

```js
78 function renderStores(s) {
79   const edge = Object.fromEntries(s.edge.map((e) => [e.storeId, e]));
82   return `<div class="store st-${st.status}..." data-store="${esc(st.storeId)}" tabindex="0" role="button" aria-pressed="...">
86     <button class="wan..." data-wan="${esc(st.storeId)}" data-up="${e.wanUp}">...`;
89   const sel = $("#f-store");
90   if (sel.options.length <= 1) for (const st of s.stores) sel.add(new Option(st.storeId, st.storeId));
```

- **Beginner:** draws a card per store. Line 79 turns a list into a lookup by store id. `data-store` and `data-wan` attach the store id to the element, so a click handler knows which store was clicked. Line 90 fills the store dropdown once.
- **Staff:** `Object.fromEntries(list.map(...))` builds an index: O(1) lookups instead of searching the list for each card. The card is a `div` acting as a button, so it needs `tabindex="0"` (keyboard focusable), `role="button"` and `aria-pressed`. A real `<button>` gives you that for free, which is the better default. Line 90 only adds options when the list is empty, so the user's dropdown selection isn't reset every second.

```js
104 function renderDevices(s) {
106   const rank = { BREACH: 0, OFFLINE: 1, UNKNOWN: 3, OK: 2 };
107   const rows = s.devices
108     .filter((d) => (!ui.store || d.storeId === ui.store) && ... && (!q || d.deviceId.includes(q)))
111     .sort((a, b) => rank[a.status] - rank[b.status] || (b.risk ?? 0) - (a.risk ?? 0) || a.deviceId.localeCompare(b.deviceId));
```

- **Beginner:** filter the device list by the chosen store, status and search text, then sort so problems are at the top.
- **Staff:** the sort chains tie-breakers with `||`: status first, then risk (highest first), then name. The last key makes the order **deterministic**, so rows don't jump around between renders. Filtering happens on the client because the full list is small (~100). With 50,000 devices, filtering, sorting and paging must move to the server (a query API with `?store=&status=&cursor=`), as the history endpoint already does.

## Events (lines 132–146)

```js
132 document.addEventListener("click", async (e) => {
133   const wan = e.target.closest("[data-wan]");
134   if (wan) { e.stopPropagation(); await post("/api/chaos", {...}); toast(...); return; }
135   const store = e.target.closest("[data-store]");
136   if (store) { ui.store = ui.store === store.dataset.store ? "" : store.dataset.store; render(); return; }
137   const dev = e.target.closest("[data-device]");
138   if (dev) openDevice(dev.dataset.device);
139 });
```

- **Beginner:** one click listener for the whole page. It looks at what was clicked and decides: WAN button, store card, or device row.
- **Staff:** this is **event delegation**. Because `render()` replaces the HTML every second, listeners attached to individual buttons would be thrown away. One listener on `document` survives every re-render. `closest()` walks up from the clicked element, so a click on the text *inside* a button still finds the button. The WAN button is checked **first**, because it sits inside a store card; the `return` keeps that click from also toggling the store filter.

```js
140 document.addEventListener("keydown", (e) => {
141   if (e.key === "Escape") closeDrawer();
142   if (e.key === "Enter" && e.target.matches("[data-device],[data-store]")) e.target.click();
143 });
```

- **Beginner:** Escape closes the side panel; Enter on a focused row or card acts like a click.
- **Staff:** keyboard support for elements that aren't native buttons. This is the extra work you take on when you use `div` instead of `button`.

## Talking to the API (lines 148–163)

```js
148 async function post(url, body, headers = {}) {
149   const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
150   const data = await r.json().catch(() => ({}));
151   if (!r.ok) toast(`Failed: ${apiError(data, r.status)}`);
152   return { ok: r.ok, data };
153 }
156 function apiError(data, status) {
157   const e = data?.error;
158   if (!e) return `HTTP ${status}`;
159   const issue = Array.isArray(e.details) && e.details[0]?.message;
160   return issue ? `${e.message}: ${issue}` : e.message;
161 }
```

- **Beginner:** send JSON to the server, read the JSON answer, and if it failed, show the server's reason. `apiError` builds that reason from the server's error format.
- **Staff:**
  - `fetch` only rejects on **network** failure. A 400 or 500 still resolves, so you must check `r.ok` (status 200–299). This trips up many people.
  - `.catch(() => ({}))` handles error responses that aren't JSON (a proxy's HTML 502 page), which would otherwise throw.
  - **`apiError` is the fix for bug #13.** The original checked `typeof data.error === "string"`, but the API returns `{ error: { code, message, details } }` (`src/platform/http.ts`), so every failure said "invalid request". The final browser check also caught `saveMax()` showing a vague "Save failed" because it didn't use this path. For validation errors, the useful text lives in `details` (zod issues), so the user now sees *"request validation failed: Number must be less than or equal to 80"*. **One error shape on the server, one function that reads it on the client.**
  - `...headers` lets callers add headers such as `Idempotency-Key`.
  - Missing: a **timeout**. `fetch` waits forever by default; production code passes `signal: AbortSignal.timeout(10_000)`.

## The device panel (lines 159–205)

```js
159 async function openDevice(id) {
160   if (ui.selected !== id) lastFocus = document.activeElement;
164   await loadDevice();
165   $("#d-close").focus();
167   detailTimer = setInterval(loadDevice, 2000);
168 }
```

- **Beginner:** open the side panel, load the device's data, then reload it every 2 seconds.
- **Staff:** focus management: remember what had focus, move focus into the panel, and give it back on close (line 175). Without it, keyboard and screen-reader users get lost. **A real race condition:** `setInterval` calls `loadDevice` every 2 s regardless of whether the last call finished. On a slow network, responses can arrive **out of order**, so an older response could overwrite newer data. Fixes: a `setTimeout` chain (schedule the next load only after the current one finishes), or a request counter that ignores stale responses, or `AbortController` to cancel the previous request. TanStack Query and SWR handle this for you.

```js
179 async function loadDevice() {
182   const [r, sr] = await Promise.all([fetch(`/api/devices/${id}`), fetch(`/api/devices/${id}/series?range=${ui.range}`)]);
185   const series = sr.ok ? await sr.json() : { resolution: "–", points: [] };
```

- **Beginner:** ask for the device details and the chart data at the same time, then wait for both.
- **Staff:** `Promise.all` runs both requests **in parallel**: total time ≈ the slower one, not the sum. Line 185 is **graceful degradation**: if the chart data fails, the panel still shows the device with an empty chart instead of failing completely. `encodeURIComponent(id)` (line 181) protects the URL from ids containing `/`, `?` or spaces.

```js
194   if (document.activeElement !== maxIn) maxIn.value = p.maxTempC ?? "";
```

- **Beginner:** fill in the threshold input, unless the user is typing in it.
- **Staff:** without this check, the 2-second refresh would overwrite what the user is typing. It's a small line that shows you thought about real use.

## Sending a command (lines 207–215)

```js
210   const body = { deviceId: ui.selected, type: c.dataset.cmd, ttlMs: Number($("#d-ttl").value) };
212   const r = await post("/api/commands", body, { "idempotency-key": crypto.randomUUID() });
213   if (r.ok) toast(`${body.type} accepted · trace ${r.data.traceId.slice(0, 8)}…`);
```

- **Beginner:** build the command, send it with a random unique key, and show the trace id from the answer.
- **Staff:** **this is where the journey starts.** `crypto.randomUUID()` creates an **idempotency key**: one per *click*. If the network drops after the server saved the command and the request is retried (by the browser, the gateway or the user), the server sees the same key and returns the **same command** instead of creating a second one. A second defrost is harmless; a second payment is not, which is why every payment API (Stripe, Adyen) works this way. The key must be created **per user intent**, never per retry. The trace id lets you `grep` the logs of all nine services for this one click.

## Optimistic concurrency from the browser (lines 240–252)

```js
234   const cur = await fetch(`/api/admin/devices/${encodeURIComponent(id)}`);
236   const etag = cur.headers.get("etag");
237   const r = await fetch(`/api/admin/devices/...`, { method: "PATCH", headers: { ..., "if-match": etag }, body: ... });
248   if (r.status === 412) return toast("Someone else changed this device first. Reloaded; try again.");
249   if (!r.ok) return toast(`Save failed: ${apiError(await r.json().catch(() => ({})), r.status)}`);
```

- **Beginner:** read the device and its version number, then save the change saying "only if it's still this version". If someone else saved first, the server answers 412 and we tell the user.
- **Staff:** standard HTTP for **lost-update prevention**: `ETag` (the version you read) + `If-Match` (apply only if unchanged) → `412 Precondition Failed`. No locks are held while the user thinks, which is why it's called *optimistic*. Note the honest weakness here: it reads the version just before saving, not when the form was opened. A stricter UI keeps the ETag from when the panel was loaded, so edits made while the form was open are detected too.

## The chart (lines 247–293)

```js
251   const W = el.clientWidth || 640, H = 220, m = { l: 44, r: 12, t: 12, b: 24 };
257   const sx = (t) => m.l + ((t - x0) / Math.max(1, x1 - x0)) * (W - m.l - m.r);
258   const sy = (v) => m.t + (1 - (v - y0) / (y1 - y0)) * (H - m.t - m.b);
```

- **Beginner:** `sx` and `sy` turn a time and a temperature into pixel positions inside the chart, leaving margins for the axis labels.
- **Staff:** these are **scales**, the core idea of D3: map a data domain `[x0, x1]` to a pixel range `[left, right]`. `1 - …` flips y because SVG's y grows downward. `Math.max(1, …)` avoids dividing by zero with a single point.

```js
273   hit.addEventListener("mousemove", (ev) => {
275     const mx = ((ev.clientX - r.left) / r.width) * W;
277     for (const p of pts) if (Math.abs(sx(p.ts) - mx) < Math.abs(sx(best.ts) - mx)) best = p;
```

- **Beginner:** when the mouse moves over the chart, find the closest data point and show its value.
- **Staff:** line 275 converts screen pixels back into SVG coordinates (the SVG may be scaled). The search is linear (O(n)), fine for a few hundred points. For 100,000 points you'd binary-search the sorted timestamps (O(log n)) and downsample on the server, which `/series` already does with rollups.

```js
288 function niceTicks(a, b, n) {
289   const step0 = (b - a) / n, mag = 10 ** Math.floor(Math.log10(step0));
290   const step = [1, 2, 5, 10].map((s) => s * mag).find((s) => s >= step0);
```

- **Beginner:** picks round numbers for the axis labels (like -20, -15, -10) instead of ugly ones (-19.37).
- **Staff:** the classic "nice numbers" algorithm: round the step to 1, 2 or 5 times a power of ten. `Math.round(v * 100) / 100` (line 291) removes floating-point noise like `-14.999999999`.

## What a staff engineer would change for production

| Now | Production |
|---|---|
| `innerHTML` + manual `esc` | A framework with escaping by default (React, Svelte), plus a Content-Security-Policy header |
| Whole snapshot every second | Deltas, server-side filtering and pagination |
| `setInterval` polling in the panel | A request library that cancels or ignores stale responses |
| No `fetch` timeout | `AbortSignal.timeout()` on every request |
| Hand-written types in JS | TypeScript types shared with the backend, or generated from an OpenAPI schema |
| No frontend tests | Component tests, plus one Playwright end-to-end test of "send a command" |
