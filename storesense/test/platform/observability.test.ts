import assert from "node:assert/strict";
import { test } from "node:test";
import { z } from "zod";
import { childOf, currentContext, inSpan, parseTraceparent, runWithContext, toTraceparent } from "../../src/platform/context.js";
import { HttpError, Router, sendJson, startHttpServer } from "../../src/platform/http.js";
import { Lifecycle } from "../../src/platform/lifecycle.js";
import { createLogger } from "../../src/platform/log.js";
import { Registry } from "../../src/platform/metrics.js";

test("traceparent round-trips and child spans keep the trace id", () => {
  const root = childOf(null);
  const parsed = parseTraceparent(toTraceparent(root))!;
  assert.equal(parsed.traceId, root.traceId);
  const child = childOf(parsed);
  assert.equal(child.traceId, root.traceId);
  assert.notEqual(child.spanId, root.spanId);
  assert.equal(parseTraceparent("garbage"), null);
});

test("context follows async work across awaits and timers", async () => {
  const ctx = childOf(null);
  const seen = await runWithContext(ctx, async () => {
    await new Promise(r => setTimeout(r, 5));
    return inSpan(() => currentContext()!.traceId);
  });
  assert.equal(seen, ctx.traceId);
  assert.equal(currentContext(), undefined);
});

test("histogram quantiles match the PromQL interpolation", () => {
  const h = new Registry().histogram("t", "t", [0.1, 0.2, 0.4]);
  for (let i = 0; i < 100; i++) h.observe(i < 90 ? 0.05 : 0.3);
  assert.ok(h.quantile(0.5)! <= 0.1);
  assert.ok(h.quantile(0.99)! > 0.2 && h.quantile(0.99)! <= 0.4);
});

test("http server: routing, validation errors, health, readiness, metrics", async () => {
  const metrics = new Registry();
  const lifecycle = new Lifecycle(createLogger({ test: true }));
  let ready = false;
  lifecycle.addReadinessCheck("bootstrapped", () => ready);
  const router = new Router()
    .get("/items/:id", (req, res) => sendJson(res, 200, { id: req.params.id, trace: currentContext()?.traceId }))
    .post("/items", async (req, res) => sendJson(res, 201, await req.body(z.object({ name: z.string() }))))
    .get("/boom", () => { throw new HttpError(409, "conflict", "nope"); });
  const server = await startHttpServer({ service: "t", port: 0, router, log: createLogger({ test: true }), metrics, lifecycle });
  const base = `http://localhost:${(server.address() as { port: number }).port}`;
  try {
    const tp = toTraceparent(childOf(null));
    const r1 = await fetch(`${base}/items/a%20b`, { headers: { traceparent: tp } });
    const j1 = await r1.json() as { id: string; trace: string };
    assert.equal(j1.id, "a b");
    assert.equal(j1.trace, parseTraceparent(tp)!.traceId);            // trace continued from the caller

    const bad = await fetch(`${base}/items`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name: 1 }) });
    assert.equal(bad.status, 400);
    assert.equal(((await bad.json()) as { error: { code: string } }).error.code, "validation_failed");

    assert.equal((await fetch(`${base}/boom`)).status, 409);
    // Regression: a malformed percent-encoding used to throw outside the try and kill the process.
    assert.equal((await fetch(`${base}/items/%E0%A4%A`)).status, 400);
    assert.equal((await fetch(`${base}/items/ok`)).status, 200); // and the server is still alive
    assert.equal((await fetch(`${base}/nope`)).status, 404);
    assert.equal((await fetch(`${base}/items/x`, { method: "DELETE" })).status, 405);
    assert.equal((await fetch(`${base}/readyz`)).status, 503);
    ready = true;
    assert.equal((await fetch(`${base}/readyz`)).status, 200);
    const prom = await (await fetch(`${base}/metrics`)).text();
    assert.match(prom, /http_server_request_duration_seconds_count\{method="GET",route="\/items\/:id",status="200"\} 2/);
    assert.match(prom, /http_server_request_duration_seconds_count\{method="GET",route="bad_path",status="400"\} 1/);
  } finally {
    server.close();
  }
});
