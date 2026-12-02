import { circuitState } from '../metrics.ts';

/**
 * CIRCUIT BREAKER: stop calling a dependency that is failing.
 *
 *   CLOSED ──(failure rate ≥ threshold over the last N calls)──▶ OPEN
 *   OPEN ──(resetTimeoutMs passed)──▶ HALF_OPEN (let a few trial calls through)
 *   HALF_OPEN ──trial succeeds──▶ CLOSED     HALF_OPEN ──trial fails──▶ OPEN
 *
 * While OPEN, calls fail immediately (microseconds) instead of waiting for timeouts.
 * That protects the caller's threads, connections and latency, and gives the
 * failing service room to recover instead of being hammered by retries.
 */
export type BreakerState = 'closed' | 'open' | 'half_open';

export class CircuitOpenError extends Error {
  constructor(name: string) {
    super(`Circuit "${name}" is open`);
    this.name = 'CircuitOpenError';
  }
}

export type BreakerOptions = {
  name: string;
  windowSize?: number;          // look at the last N calls
  minimumCalls?: number;        // don't judge on too few calls
  failureRateThreshold?: number; // 0..1
  resetTimeoutMs?: number;
  halfOpenMaxCalls?: number;
  isFailure?: (err: unknown) => boolean; // e.g. a 404 is not the dependency's fault
  now?: () => number;
};

export class CircuitBreaker {
  readonly name: string;
  private readonly windowSize: number;
  private readonly minimumCalls: number;
  private readonly threshold: number;
  private readonly resetTimeoutMs: number;
  private readonly halfOpenMaxCalls: number;
  private readonly isFailure: (err: unknown) => boolean;
  private readonly now: () => number;

  private state: BreakerState = 'closed';
  private results: boolean[] = []; // true = failure, newest last
  private openedAt = 0;
  private halfOpenInFlight = 0;

  constructor(opts: BreakerOptions) {
    this.name = opts.name;
    this.windowSize = opts.windowSize ?? 20;
    this.minimumCalls = opts.minimumCalls ?? 10;
    this.threshold = opts.failureRateThreshold ?? 0.5;
    this.resetTimeoutMs = opts.resetTimeoutMs ?? 5_000;
    this.halfOpenMaxCalls = opts.halfOpenMaxCalls ?? 1;
    this.isFailure = opts.isFailure ?? (() => true);
    this.now = opts.now ?? Date.now;
  }

  getState(): BreakerState {
    if (this.state === 'open' && this.now() - this.openedAt >= this.resetTimeoutMs) {
      this.transition('half_open');
    }
    return this.state;
  }

  async execute<T>(fn: () => Promise<T>): Promise<T> {
    const state = this.getState();
    if (state === 'open') throw new CircuitOpenError(this.name);
    if (state === 'half_open') {
      if (this.halfOpenInFlight >= this.halfOpenMaxCalls) throw new CircuitOpenError(this.name);
      this.halfOpenInFlight++;
    }
    try {
      const result = await fn();
      this.record(false, state);
      return result;
    } catch (err) {
      this.record(this.isFailure(err), state);
      throw err;
    } finally {
      if (state === 'half_open') this.halfOpenInFlight--;
    }
  }

  private record(failed: boolean, stateAtStart: BreakerState): void {
    if (stateAtStart === 'half_open') {
      this.transition(failed ? 'open' : 'closed');
      return;
    }
    this.results.push(failed);
    if (this.results.length > this.windowSize) this.results.shift();
    if (this.results.length >= this.minimumCalls) {
      const failures = this.results.filter(Boolean).length;
      if (failures / this.results.length >= this.threshold) this.transition('open');
    }
  }

  private transition(to: BreakerState): void {
    if (this.state === to) return;
    this.state = to;
    if (to === 'open') this.openedAt = this.now();
    if (to === 'closed') this.results = [];
    circuitState.set({ name: this.name }, to === 'open' ? 1 : 0);
  }
}
