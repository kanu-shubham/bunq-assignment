import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";

/**
 * Request/trace context that follows async work automatically.
 *
 * AsyncLocalStorage is how Node carries "which request am I serving?" across
 * awaits, timers and callbacks without passing it through every function.
 * Every log line and every outgoing message (HTTP or Kafka) reads it, which is
 * what lets one trace id follow a click from the browser through the gateway,
 * the command API, the outbox relay, Kafka, the store gateway and back.
 *
 * The wire format is W3C Trace Context (`traceparent`), the same header
 * OpenTelemetry uses, so swapping in a real tracer later changes nothing on the wire.
 */
export interface TraceContext {
  traceId: string;   // 32 hex chars, shared by every span in one trace
  spanId: string;    // 16 hex chars, this unit of work
  parentSpanId?: string;
}

const als = new AsyncLocalStorage<TraceContext>();

export const currentContext = (): TraceContext | undefined => als.getStore();
export const runWithContext = <T>(ctx: TraceContext, fn: () => T): T => als.run(ctx, fn);

export const newTraceId = () => randomBytes(16).toString("hex");
export const newSpanId = () => randomBytes(8).toString("hex");

const TRACEPARENT = /^00-([0-9a-f]{32})-([0-9a-f]{16})-[0-9a-f]{2}$/;

export function parseTraceparent(header: string | undefined | null): { traceId: string; spanId: string } | null {
  const m = header ? TRACEPARENT.exec(header.trim()) : null;
  if (!m || /^0+$/.test(m[1]!)) return null;
  return { traceId: m[1]!, spanId: m[2]! };
}

export const toTraceparent = (ctx: TraceContext) => `00-${ctx.traceId}-${ctx.spanId}-01`;

/** A new span: continues the incoming trace if there is one, otherwise starts a trace. */
export function childOf(parent: { traceId: string; spanId: string } | null | undefined): TraceContext {
  return parent
    ? { traceId: parent.traceId, spanId: newSpanId(), parentSpanId: parent.spanId }
    : { traceId: newTraceId(), spanId: newSpanId() };
}

/** Run fn in a child span of the current context (or a new trace). */
export const inSpan = <T>(fn: () => T): T => runWithContext(childOf(currentContext()), fn);
