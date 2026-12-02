import { OverloadedError } from "../resilience/errors.js";

/**
 * Counting semaphore: at most `max` holders at once; others wait in a FIFO
 * queue, which itself is bounded (maxQueue) so overload turns into a fast
 * rejection instead of unbounded memory growth and ever-rising latency.
 *
 * Node runs your JS on one thread, but I/O is concurrent: 10,000 un-awaited
 * fetches really do open 10,000 sockets. A semaphore is how you say
 * "at most 20 DB queries in flight from this process".
 */
export class Semaphore {
  private active = 0;
  private queue: Array<{ resolve: () => void; reject: (e: unknown) => void }> = [];

  constructor(readonly max: number, readonly maxQueue = Infinity) {
    if (max < 1) throw new Error("max must be >= 1");
  }

  get inFlight() { return this.active; }
  get waiting() { return this.queue.length; }

  tryAcquire(): (() => void) | null {
    if (this.active >= this.max) return null;
    this.active++;
    return this.releaser();
  }

  async acquire(signal?: AbortSignal): Promise<() => void> {
    const fast = this.tryAcquire();
    if (fast) return fast;
    if (this.queue.length >= this.maxQueue) throw new OverloadedError(`semaphore queue full (${this.maxQueue})`);
    await new Promise<void>((resolve, reject) => {
      const entry = { resolve, reject };
      this.queue.push(entry);
      signal?.addEventListener("abort", () => {
        const i = this.queue.indexOf(entry);
        if (i >= 0) { this.queue.splice(i, 1); reject(signal.reason); }
      }, { once: true });
    });
    return this.releaser();
  }

  async run<T>(fn: () => Promise<T>, signal?: AbortSignal): Promise<T> {
    const release = await this.acquire(signal);
    try { return await fn(); } finally { release(); }
  }

  private releaser() {
    let released = false;
    return () => {
      if (released) return; // double release would corrupt the count
      released = true;
      const next = this.queue.shift();
      if (next) next.resolve(); // hand the slot straight to the next waiter
      else this.active--;
    };
  }
}
