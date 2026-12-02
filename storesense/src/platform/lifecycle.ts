import type { Logger } from "./log.js";
import { sleep } from "./resilience/errors.js";

/**
 * Graceful shutdown and readiness.
 *
 * On SIGTERM (what Kubernetes/ECS/systemd send) a service must:
 *  1. report NOT ready, so the load balancer stops sending new traffic;
 *  2. wait a moment for that to propagate;
 *  3. stop taking new work (close HTTP listener, stop consuming);
 *  4. finish in-flight work and flush buffers (pending batches, producer);
 *  5. close connections (Kafka, DB pool) and exit 0.
 * Done in reverse order of startup. Skipping this loses in-flight data and
 * shows up as errors on every deploy.
 *
 * Liveness vs readiness: liveness = "restart me if false" (process is wedged);
 * readiness = "don't route to me yet" (still bootstrapping, or shutting down).
 */
export class Lifecycle {
  private hooks: Array<{ name: string; fn: () => Promise<void> | void }> = [];
  private readyChecks: Array<{ name: string; check: () => boolean }> = [];
  private stopping = false;

  constructor(private log: Logger, private opts: { drainDelayMs?: number; hookTimeoutMs?: number } = {}) {}

  /** Register cleanup. Hooks run last-registered-first. */
  onShutdown(name: string, fn: () => Promise<void> | void) { this.hooks.push({ name, fn }); }
  addReadinessCheck(name: string, check: () => boolean) { this.readyChecks.push({ name, check }); }

  get isShuttingDown() { return this.stopping; }

  readiness(): { ready: boolean; checks: Record<string, boolean> } {
    const checks = Object.fromEntries(this.readyChecks.map(c => [c.name, c.check()]));
    return { ready: !this.stopping && Object.values(checks).every(Boolean), checks };
  }

  installSignalHandlers() {
    process.once("SIGTERM", () => void this.shutdown("SIGTERM"));
    process.once("SIGINT", () => void this.shutdown("SIGINT"));
    process.on("unhandledRejection", err => { this.log.error("unhandled promise rejection", { err }); void this.shutdown("unhandledRejection", 1); });
    process.on("uncaughtException", err => { this.log.error("uncaught exception", { err }); void this.shutdown("uncaughtException", 1); });
  }

  async shutdown(reason: string, exitCode = 0) {
    if (this.stopping) return;
    this.stopping = true;
    this.log.info("shutting down", { reason });
    await sleep(this.opts.drainDelayMs ?? 0);
    for (const h of [...this.hooks].reverse()) {
      try {
        await Promise.race([Promise.resolve(h.fn()), sleep(this.opts.hookTimeoutMs ?? 10_000).then(() => { throw new Error("timeout"); })]);
        this.log.debug("shutdown hook done", { hook: h.name });
      } catch (err) {
        this.log.error("shutdown hook failed", { hook: h.name, err });
        exitCode = exitCode || 1;
      }
    }
    this.log.info("bye", { exitCode });
    process.exit(exitCode);
  }
}
