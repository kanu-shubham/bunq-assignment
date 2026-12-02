import { BreakerOpenError } from "./errors.js";

export type BreakerState = "CLOSED" | "OPEN" | "HALF_OPEN";

export interface BreakerOptions {
  windowSize?: number;        // last N calls considered
  minCalls?: number;          // don't judge on tiny samples
  failureRate?: number;       // open when failures / calls >= this
  openMs?: number;            // how long to fail fast before probing
  halfOpenProbes?: number;    // trial calls allowed while HALF_OPEN
  isFailure?: (err: unknown) => boolean;
  onStateChange?: (from: BreakerState, to: BreakerState) => void;
  now?: () => number;
}

/**
 * Circuit breaker. CLOSED: calls flow, outcomes are recorded in a rolling
 * window. Too many failures -> OPEN: calls fail immediately for openMs (no
 * timeouts to wait for, no load on the sick dependency). Then HALF_OPEN: a few
 * probe calls go through; success closes it, failure re-opens it.
 *
 * It protects both sides: callers stop burning threads/sockets/latency on a
 * dependency that's down, and the dependency gets breathing room to recover.
 */
export class CircuitBreaker {
  private state: BreakerState = "CLOSED";
  private window: boolean[] = [];   // true = failure
  private openedAt = 0;
  private probesInFlight = 0;
  private readonly o: Required<Omit<BreakerOptions, "onStateChange">> & Pick<BreakerOptions, "onStateChange">;

  constructor(readonly name: string, opts: BreakerOptions = {}) {
    this.o = {
      windowSize: 20, minCalls: 10, failureRate: 0.5, openMs: 5_000, halfOpenProbes: 1,
      isFailure: () => true, now: Date.now, ...opts,
    };
  }

  get current(): BreakerState {
    if (this.state === "OPEN" && this.o.now() - this.openedAt >= this.o.openMs) this.transition("HALF_OPEN");
    return this.state;
  }

  async exec<T>(fn: () => Promise<T>): Promise<T> {
    const s = this.current;
    if (s === "OPEN") throw new BreakerOpenError(`${this.name}: circuit open`);
    if (s === "HALF_OPEN") {
      if (this.probesInFlight >= this.o.halfOpenProbes) throw new BreakerOpenError(`${this.name}: circuit half-open, probe in flight`);
      this.probesInFlight++;
    }
    try {
      const result = await fn();
      this.record(false, s === "HALF_OPEN");
      return result;
    } catch (err) {
      this.record(this.o.isFailure(err), s === "HALF_OPEN");
      throw err;
    } finally {
      if (s === "HALF_OPEN") this.probesInFlight--;
    }
  }

  private record(failed: boolean, probe: boolean) {
    if (probe) {
      if (failed) { this.trip(); } else { this.window = []; this.transition("CLOSED"); }
      return;
    }
    this.window.push(failed);
    if (this.window.length > this.o.windowSize) this.window.shift();
    const failures = this.window.filter(Boolean).length;
    if (this.state === "CLOSED" && this.window.length >= this.o.minCalls && failures / this.window.length >= this.o.failureRate) this.trip();
  }

  private trip() { this.openedAt = this.o.now(); this.transition("OPEN"); }
  private transition(to: BreakerState) {
    if (to === this.state) return;
    const from = this.state;
    this.state = to;
    this.o.onStateChange?.(from, to);
  }
}
