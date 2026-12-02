import { currentContext } from "./context.js";

/**
 * Structured JSON logger. One JSON object per line on stdout: machine-parseable
 * (Loki, ELK, CloudWatch), carries the trace id automatically, never blocks on
 * string formatting when the level is disabled.
 *
 * Why not console.log? Unstructured text can't be filtered by field, and you
 * can't join log lines from 9 services without a shared trace id.
 * (In a real codebase you'd use pino, which does the same thing faster.)
 */
export type Level = "debug" | "info" | "warn" | "error";
const RANK: Record<Level, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const threshold = RANK[(process.env.LOG_LEVEL as Level) ?? "info"] ?? RANK.info;
const pretty = process.env.LOG_FORMAT === "pretty";

export interface Logger {
  debug(msg: string, fields?: Record<string, unknown>): void;
  info(msg: string, fields?: Record<string, unknown>): void;
  warn(msg: string, fields?: Record<string, unknown>): void;
  error(msg: string, fields?: Record<string, unknown>): void;
  child(bindings: Record<string, unknown>): Logger;
}

function serialise(v: unknown): unknown {
  if (v instanceof Error) {
    const e = v as Error & { code?: unknown; cause?: unknown };
    return { name: e.name, message: e.message, code: e.code, stack: e.stack?.split("\n").slice(0, 6).join("\n"), cause: e.cause ? serialise(e.cause) : undefined };
  }
  return v;
}

export function createLogger(bindings: Record<string, unknown> = {}): Logger {
  const write = (level: Level, msg: string, fields?: Record<string, unknown>) => {
    if (RANK[level] < threshold) return;
    const ctx = currentContext();
    const rec: Record<string, unknown> = { ts: new Date().toISOString(), level, msg, ...bindings };
    if (ctx) rec.traceId = ctx.traceId;
    if (fields) for (const [k, v] of Object.entries(fields)) rec[k] = serialise(v);
    if (pretty) {
      const { ts, level: l, msg: m, ...rest } = rec;
      const extra = Object.keys(rest).length ? " " + JSON.stringify(rest) : "";
      (level === "error" ? process.stderr : process.stdout).write(`${String(ts).slice(11, 23)} ${String(l).toUpperCase().padEnd(5)} ${m}${extra}\n`);
    } else {
      (level === "error" ? process.stderr : process.stdout).write(JSON.stringify(rec) + "\n");
    }
  };
  return {
    debug: (m, f) => write("debug", m, f),
    info: (m, f) => write("info", m, f),
    warn: (m, f) => write("warn", m, f),
    error: (m, f) => write("error", m, f),
    child: b => createLogger({ ...bindings, ...b }),
  };
}

export const rootLogger = createLogger();
