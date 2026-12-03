// StoreSense dashboard: one SSE stream for the overview, REST for device detail and actions.
const $ = (s) => document.querySelector(s);
const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const fmtT = (v) => (v === null || v === undefined ? "–" : `${v.toFixed(1)} °C`);
const ago = (ts) => {
  if (!ts) return "–";
  const s = Math.max(0, Math.round((Date.now() - ts) / 1000));
  return s < 60 ? `${s}s ago` : s < 3600 ? `${Math.floor(s / 60)}m ago` : `${Math.floor(s / 3600)}h ago`;
};
const clock = (ts) => new Date(ts).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit", second: "2-digit" });

// Status never relies on colour alone: icon + label + colour.
const STATUS = {
  OK: ["✓", "OK"], WARNING: ["!", "Warning"], CRITICAL: ["✕", "Critical"], STORE_OFFLINE: ["⌁", "Store offline"],
  BREACH: ["✕", "Breach"], OFFLINE: ["⌁", "Offline"], UNKNOWN: ["?", "Waiting"],
};
const badge = (s) => { const [i, l] = STATUS[s] ?? STATUS.UNKNOWN; return `<span class="badge s-${esc(s)}"><i aria-hidden="true">${i}</i>${l}</span>`; };
const ALERT = {
  TEMP_BREACH: ["CRITICAL", "Temperature breach"], TEMP_RESOLVED: ["OK", "Resolved"],
  OFFLINE: ["OFFLINE", "Offline"], BACK_ONLINE: ["OK", "Back online"],
};

const ui = { store: "", status: "", q: "", selected: null, snap: null, range: "15m" };

// ---------- theme ----------
try { const t = localStorage.getItem("ss-theme"); if (t) document.documentElement.dataset.theme = t; } catch {}
$("#theme").onclick = () => {
  const dark = document.documentElement.dataset.theme
    ? document.documentElement.dataset.theme === "dark"
    : matchMedia("(prefers-color-scheme: dark)").matches;
  document.documentElement.dataset.theme = dark ? "light" : "dark";
  try { localStorage.setItem("ss-theme", document.documentElement.dataset.theme); } catch {}
  if (ui.detail) renderChart(ui.detail);
};

// ---------- stream ----------
function connect() {
  const es = new EventSource("/api/stream");
  es.addEventListener("snapshot", (e) => { ui.snap = JSON.parse(e.data); render(); setConn(true); });
  es.onerror = () => setConn(false);
}
function setConn(live) {
  $("#conn").classList.toggle("live", live);
  $("#conn-label").textContent = live ? "Live" : "Reconnecting";
}

function render() {
  const s = ui.snap;
  $("#bus-pill").textContent = `${s.bus === "kafka" ? "Kafka" : "in-memory bus"} · ${s.storage === "postgres" ? "Postgres" : "in-memory store"}`;
  renderKpis(s);
  renderStores(s);
  renderAlerts(s);
  renderDevices(s);
  renderPipeline(s);
}

function sparkline(values) {
  if (values.length < 2) return "";
  const w = 200, h = 28, max = Math.max(1, ...values);
  const pts = values.map((v, i) => `${((i / (values.length - 1)) * w).toFixed(1)},${(h - 2 - (v / max) * (h - 4)).toFixed(1)}`).join(" ");
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" role="img" aria-label="Readings per second, last minute">
    <polyline points="${pts}" fill="none" stroke="var(--series-1)" stroke-width="2" vector-effect="non-scaling-stroke" stroke-linejoin="round"/></svg>`;
}

function renderKpis(s) {
  const k = s.kpis;
  const tiles = [
    { label: "Devices online", value: `${k.online}<small> / ${k.devices}</small>`, foot: `${k.devices - k.online} offline or waiting` },
    { label: "Active alerts", value: k.activeAlerts, foot: `${k.breaches} temperature breach${k.breaches === 1 ? "" : "es"}`, alert: k.activeAlerts > 0 },
    { label: "Failure risk ≥ 70%", value: k.atRisk, foot: `${k.openWorkOrders} open work order${k.openWorkOrders === 1 ? "" : "s"}` },
    { label: "Readings / s", value: k.readingsPerSec, extra: sparkline(s.throughput) },
    { label: "Rejected to DLQ", value: k.dlq, foot: "bad payloads, see Pipeline below" },
    { label: "Max consumer lag", value: k.maxLag, foot: k.maxLag > 100 ? "catching up" : "keeping up" },
  ];
  $("#kpis").innerHTML = tiles.map((t) => `<div class="kpi${t.alert ? " alert" : ""}"><div class="label">${t.label}</div><div class="value">${t.value}</div>${t.extra ?? `<div class="foot">${t.foot}</div>`}</div>`).join("");
}

function renderStores(s) {
  const edge = Object.fromEntries(s.edge.map((e) => [e.storeId, e]));
  $("#stores").innerHTML = s.stores.map((st) => {
    const e = edge[st.storeId] ?? { wanUp: true, queued: 0 };
    return `<div class="store st-${st.status}${ui.store === st.storeId ? " selected" : ""}" data-store="${esc(st.storeId)}" tabindex="0" role="button" aria-pressed="${ui.store === st.storeId}">
      <div class="row"><span class="name">${esc(st.storeId)}</span>${badge(st.status)}</div>
      <div class="meta">${st.online}/${st.devices} online${st.breach ? ` · ${st.breach} breach` : ""}${st.atRisk ? ` · ${st.atRisk} at risk` : ""}</div>
      <div class="row"><span class="meta">${e.wanUp ? "WAN up" : `WAN down · ${e.queued} queued`}</span>
        <button class="wan${e.wanUp ? "" : " down"}" data-wan="${esc(st.storeId)}" data-up="${e.wanUp}">${e.wanUp ? "Cut WAN" : "Restore WAN"}</button></div>
    </div>`;
  }).join("");
  const sel = $("#f-store");
  if (sel.options.length <= 1) for (const st of s.stores) sel.add(new Option(st.storeId, st.storeId));
  sel.value = ui.store;
}

function renderAlerts(s) {
  $("#alert-count").textContent = `${s.kpis.activeAlerts} open`;
  $("#alerts").innerHTML = s.alerts.length ? s.alerts.map((a) => {
    const [st, label] = ALERT[a.type];
    return `<li>${badge(st).replace(/<\/i>.*<\/span>/, "</i></span>")}
      <div><b>${label}</b> · <button data-device="${esc(a.deviceId)}">${esc(a.deviceId)}</button><div class="detail">${esc(a.detail)}</div></div>
      <span class="when">${clock(a.ts)}</span></li>`;
  }).join("") : `<li class="empty">No alerts yet. Problems appear here within a minute.</li>`;
}

function renderDevices(s) {
  const q = ui.q.toLowerCase();
  const rank = { BREACH: 0, OFFLINE: 1, UNKNOWN: 3, OK: 2 };
  const rows = s.devices
    .filter((d) => (!ui.store || d.storeId === ui.store)
      && (!ui.status || (ui.status === "RISK" ? (d.risk ?? 0) >= 0.7 : d.status === ui.status))
      && (!q || d.deviceId.includes(q)))
    .sort((a, b) => rank[a.status] - rank[b.status] || (b.risk ?? 0) - (a.risk ?? 0) || a.deviceId.localeCompare(b.deviceId));
  $("#devices").innerHTML = rows.map((d) => {
    const hot = d.tempC !== null && d.maxTempC !== null && d.tempC > d.maxTempC;
    const risk = d.risk === null ? `<span class="hint">–</span>`
      : `<span class="risk${d.risk >= 0.7 ? " high" : ""}"><span class="bar"><span style="width:${Math.round(d.risk * 100)}%"></span></span>${Math.round(d.risk * 100)}%${d.workOrder ? ` <span class="wo">${esc(d.workOrder)}</span>` : ""}</span>`;
    const temp = d.kind === "METER" ? `${d.powerW ?? "–"} W` : fmtT(d.tempC);
    return `<tr data-device="${esc(d.deviceId)}" tabindex="0">
      <td>${esc(d.deviceId)}${d.firmware.startsWith("1.") ? ` <span class="hint" title="Legacy firmware reports °F; normalised to °C">°F fw</span>` : ""}</td>
      <td>${esc(d.storeId)}</td><td>${esc(d.kind.toLowerCase())}</td>
      <td class="num${hot ? " temp-hot" : ""}">${temp}</td><td class="num">${d.maxTempC === null ? "–" : `${d.maxTempC} °C`}</td>
      <td>${badge(d.status)}</td><td>${risk}</td><td class="num">${ago(d.lastTs)}</td></tr>`;
  }).join("") || `<tr><td colspan="8" class="empty">No devices match.</td></tr>`;
}

function renderPipeline(s) {
  $("#topics").innerHTML = s.topics.map((t) => `<tr><td><code>${esc(t.topic)}</code></td><td class="num">${t.partitions}</td><td class="num">${t.messages.toLocaleString()}</td><td class="num">${t.ratePerSec}</td></tr>`).join("");
  $("#groups").innerHTML = s.groups.map((g) => `<tr><td>${esc(g.groupId)}</td><td><code>${esc(g.topic)}</code></td><td class="num${g.lag > 100 ? " lag-hi" : ""}">${g.lag}</td></tr>`).join("");
  $("#dlq").innerHTML = s.dlq.length ? s.dlq.map((d) => `<li><b>${esc(d.deviceId)}</b> · ${clock(d.ts)}<br>${esc(d.reason)}<br><code>${esc(d.payload.slice(0, 90))}</code></li>`).join("") : `<li class="empty">Nothing rejected yet.</li>`;
}

// ---------- interactions ----------
document.addEventListener("click", async (e) => {
  const wan = e.target.closest("[data-wan]");
  if (wan) { e.stopPropagation(); await post("/api/chaos", { action: wan.dataset.up === "true" ? "wan-down" : "wan-up", storeId: wan.dataset.wan }); toast(wan.dataset.up === "true" ? `WAN cut at ${wan.dataset.wan}: gateway now buffers to its outbox` : `WAN restored at ${wan.dataset.wan}: draining outbox`); return; }
  const store = e.target.closest("[data-store]");
  if (store) { ui.store = ui.store === store.dataset.store ? "" : store.dataset.store; render(); return; }
  const dev = e.target.closest("[data-device]");
  if (dev) openDevice(dev.dataset.device);
});
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") closeDrawer();
  if (e.key === "Enter" && e.target.matches("[data-device],[data-store]")) e.target.click();
});
$("#search").oninput = (e) => { ui.q = e.target.value; render(); };
$("#f-store").onchange = (e) => { ui.store = e.target.value; render(); };
$("#f-status").onchange = (e) => { ui.status = e.target.value; render(); };

async function post(url, body, headers = {}) {
  const r = await fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) toast(`Failed: ${apiError(data, r.status)}`);
  return { ok: r.ok, data };
}
// The API's error shape is { error: { code, message, details } } (src/platform/http.ts).
// For validation errors the useful part is in details (zod issues), e.g. "Number must be less than or equal to 80".
function apiError(data, status) {
  const e = data?.error;
  if (!e) return `HTTP ${status}`;
  const issue = Array.isArray(e.details) && e.details[0]?.message;
  return issue ? `${e.message}: ${issue}` : e.message;
}
let toastT;
function toast(msg) { const t = $("#toast"); t.textContent = msg; t.classList.add("show"); clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove("show"), 3000); }

// ---------- device drawer ----------
let detailTimer, lastFocus;
async function openDevice(id) {
  if (ui.selected !== id) lastFocus = document.activeElement;
  ui.selected = id;
  $("#drawer").classList.add("open");
  $("#drawer").setAttribute("aria-hidden", "false");
  await loadDevice();
  $("#d-close").focus();
  clearInterval(detailTimer);
  detailTimer = setInterval(loadDevice, 2000);
}
function closeDrawer() {
  if (!ui.selected) return;
  ui.selected = null; ui.detail = null;
  clearInterval(detailTimer);
  $("#drawer").classList.remove("open");
  $("#drawer").setAttribute("aria-hidden", "true");
  lastFocus?.focus?.();
}
$("#d-close").onclick = closeDrawer;

async function loadDevice() {
  if (!ui.selected) return;
  const id = encodeURIComponent(ui.selected);
  const [r, sr] = await Promise.all([fetch(`/api/devices/${id}`), fetch(`/api/devices/${id}/series?range=${ui.range}`)]);
  if (!r.ok) return;
  const d = await r.json();
  const series = sr.ok ? await sr.json() : { resolution: "–", points: [] };
  d.history = series.points;
  ui.detail = d;
  $("#d-res").textContent = `· ${series.resolution === "raw" ? "raw readings" : `${series.resolution} averages from rollups`} · ${series.points.length} points`;
  $("#d-export").href = `/api/devices/${id}/export.csv`;
  const p = d.profile, st = d.state, pr = d.prediction;
  $("#d-title").textContent = p.deviceId;
  $("#d-sub").textContent = `${p.storeId} · ${p.kind.toLowerCase()} · ${p.model} · firmware ${p.firmware}${p.firmware.startsWith("1.") ? " (reports °F)" : ""}`;
  const maxIn = $("#d-max");
  if (document.activeElement !== maxIn) maxIn.value = p.maxTempC ?? "";
  $("#d-stats").innerHTML = [
    ["Status", badge(st?.status ?? "UNKNOWN")],
    [p.kind === "METER" ? "Power" : "Temperature", p.kind === "METER" ? `${st?.powerW ?? "–"} W` : fmtT(st?.tempC ?? null)],
    ["Failure risk", pr ? `${Math.round(pr.risk * 100)}%` : "–"],
    ["Compressor duty", pr ? `${Math.round(pr.dutyCycle * 100)}%` : "–"],
  ].map(([l, v]) => `<div><div class="label">${l}</div><div class="v">${v}</div></div>`).join("");
  $("#d-cmds").innerHTML = d.commands.length ? d.commands.map((c) => `<li>${badge(c.status === "APPLIED" ? "OK" : c.status === "SENT" ? "UNKNOWN" : "WARNING").replace(/<\/i>.*<\/span>/, "</i></span>")}<div><b>${esc(c.type)}</b>${c.value !== undefined ? ` ${c.value}` : ""} · ${esc(c.status)}</div><span class="when">${clock(c.issuedAt)}</span></li>`).join("") : `<li class="empty">None sent.</li>`;
  $("#d-alerts").innerHTML = d.alerts.length ? d.alerts.map((a) => `<li>${badge(ALERT[a.type][0]).replace(/<\/i>.*<\/span>/, "</i></span>")}<div><b>${ALERT[a.type][1]}</b><div class="hint">${esc(a.detail)}</div></div><span class="when">${clock(a.ts)}</span></li>`).join("") : `<li class="empty">No alerts.</li>`;
  $("#d-chart").style.display = p.kind === "METER" ? "none" : "";
  if (p.kind !== "METER") renderChart(d);
}

$("#drawer").addEventListener("click", async (e) => {
  const c = e.target.closest("[data-cmd]");
  if (c) {
    const body = { deviceId: ui.selected, type: c.dataset.cmd, ttlMs: Number($("#d-ttl").value) };
    // One key per click. If the network drops and we retry, the server returns the same command.
    const r = await post("/api/commands", body, { "idempotency-key": crypto.randomUUID() });
    if (r.ok) toast(`${body.type} accepted · trace ${r.data.traceId.slice(0, 8)}… (grep the logs for it)`);
    loadDevice();
  }
  const adm = e.target.closest("[data-admin]");
  if (adm) await saveMax();
  const rg = e.target.closest("[data-range]");
  if (rg) {
    ui.range = rg.dataset.range;
    document.querySelectorAll("#d-range button").forEach((b) => b.setAttribute("aria-pressed", String(b === rg)));
    loadDevice();
  }
  const ch = e.target.closest("[data-chaos]");
  if (ch) {
    const r = await post("/api/chaos", { action: ch.dataset.chaos, deviceId: ui.selected });
    if (r.ok) toast({ degrade: "Compressor degrading: watch duty cycle and risk climb", fail: "Compressor failed: breach alert after the breach window", kill: "Device silent: OFFLINE after the timeout", garbage: "Next payload is corrupt: check the DLQ", heal: "Device healed" }[ch.dataset.chaos]);
  }
});

// Optimistic concurrency: read the version (ETag), send it back in If-Match.
async function saveMax() {
  const id = ui.selected;
  const cur = await fetch(`/api/admin/devices/${encodeURIComponent(id)}`);
  if (!cur.ok) return toast("Could not load device");
  const etag = cur.headers.get("etag");
  const r = await fetch(`/api/admin/devices/${encodeURIComponent(id)}`, {
    method: "PATCH", headers: { "content-type": "application/json", "if-match": etag }, body: JSON.stringify({ maxTempC: Number($("#d-max").value) }),
  });
  if (r.status === 412) return toast("Someone else changed this device first. Reloaded; try again.");
  if (!r.ok) return toast(`Save failed: ${apiError(await r.json().catch(() => ({})), r.status)}`);
  toast(`Saved (version ${(await r.json()).version}). CDC will update every service in ~1 s`);
  setTimeout(loadDevice, 1200);
}

// Single-series line chart with the max-temperature rule, crosshair and tooltip.
function renderChart(d) {
  const el = $("#d-chart");
  const pts = d.history.filter((p) => p.tempC !== null);
  if (pts.length < 2) { el.innerHTML = `<p class="empty">Waiting for readings…</p>`; return; }
  const W = el.clientWidth || 640, H = 220, m = { l: 44, r: 12, t: 12, b: 24 };
  const max = d.profile.maxTempC;
  const xs = pts.map((p) => p.ts), ys = pts.map((p) => p.tempC);
  const x0 = Math.min(...xs), x1 = Math.max(...xs);
  let y0 = Math.min(...ys, max ?? Infinity), y1 = Math.max(...ys, max ?? -Infinity);
  const pad = Math.max(1, (y1 - y0) * 0.12); y0 = Math.floor(y0 - pad); y1 = Math.ceil(y1 + pad);
  const sx = (t) => m.l + ((t - x0) / Math.max(1, x1 - x0)) * (W - m.l - m.r);
  const sy = (v) => m.t + (1 - (v - y0) / (y1 - y0)) * (H - m.t - m.b);
  const ticks = niceTicks(y0, y1, 4);
  const line = pts.map((p, i) => `${i ? "L" : "M"}${sx(p.ts).toFixed(1)},${sy(p.tempC).toFixed(1)}`).join("");
  const xt = [x0, (x0 + x1) / 2, x1];
  el.innerHTML = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Temperature over time for ${esc(d.profile.deviceId)}">
    ${ticks.map((v) => `<line x1="${m.l}" x2="${W - m.r}" y1="${sy(v)}" y2="${sy(v)}" stroke="var(--grid)"/><text x="${m.l - 6}" y="${sy(v) + 4}" text-anchor="end" font-size="11" fill="var(--ink-2)">${v}°</text>`).join("")}
    <line x1="${m.l}" x2="${W - m.r}" y1="${H - m.b}" y2="${H - m.b}" stroke="var(--axis)"/>
    ${xt.map((t, i) => `<text x="${sx(t)}" y="${H - 6}" text-anchor="${["start", "middle", "end"][i]}" font-size="11" fill="var(--ink-2)">${clock(t)}</text>`).join("")}
    ${max !== null ? `<line x1="${m.l}" x2="${W - m.r}" y1="${sy(max)}" y2="${sy(max)}" stroke="var(--critical)" stroke-width="1.5" stroke-dasharray="5 4"/><text x="${W - m.r}" y="${sy(max) - 5}" text-anchor="end" font-size="11" fill="var(--ink-2)">max ${max} °C</text>` : ""}
    <path d="${line}" fill="none" stroke="var(--series-1)" stroke-width="2" stroke-linejoin="round" stroke-linecap="round"/>
    <g class="hover" style="display:none"><line class="hx" y1="${m.t}" y2="${H - m.b}" stroke="var(--axis)"/><circle class="hc" r="4.5" fill="var(--series-1)" stroke="var(--surface)" stroke-width="2"/></g>
    <rect x="${m.l}" y="${m.t}" width="${W - m.l - m.r}" height="${H - m.t - m.b}" fill="transparent" class="hit"/>
  </svg><div class="tip"></div>`;
  const svg = el.querySelector("svg"), g = el.querySelector(".hover"), tip = el.querySelector(".tip");
  const hit = el.querySelector(".hit");
  hit.addEventListener("mousemove", (ev) => {
    const r = svg.getBoundingClientRect();
    const mx = ((ev.clientX - r.left) / r.width) * W;
    let best = pts[0];
    for (const p of pts) if (Math.abs(sx(p.ts) - mx) < Math.abs(sx(best.ts) - mx)) best = p;
    const cx = sx(best.ts), cy = sy(best.tempC);
    g.style.display = ""; g.querySelector(".hx").setAttribute("x1", cx); g.querySelector(".hx").setAttribute("x2", cx);
    g.querySelector(".hc").setAttribute("cx", cx); g.querySelector(".hc").setAttribute("cy", cy);
    tip.style.display = "block";
    tip.innerHTML = `<b>${best.tempC.toFixed(2)} °C</b><br><span class="hint">${clock(best.ts)}</span>`;
    const px = (cx / W) * r.width;
    tip.style.left = `${Math.min(px + 12, r.width - 110)}px`; tip.style.top = `${(cy / H) * r.height - 40}px`;
  });
  hit.addEventListener("mouseleave", () => { g.style.display = "none"; tip.style.display = "none"; });
}
function niceTicks(a, b, n) {
  const step0 = (b - a) / n, mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 5, 10].map((s) => s * mag).find((s) => s >= step0);
  const out = []; for (let v = Math.ceil(a / step) * step; v <= b + 1e-9; v += step) out.push(Math.round(v * 100) / 100);
  return out;
}

connect();
