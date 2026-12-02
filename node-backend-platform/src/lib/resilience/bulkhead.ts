/**
 * BULKHEAD (concurrency limiter): at most N calls run at once, at most Q wait.
 * Beyond that, reject immediately ("load shedding").
 *
 * Why: Node never runs out of threads, but it runs out of memory, sockets and
 * downstream capacity. Accepting unlimited work makes EVERY request slow; rejecting
 * the excess keeps the accepted ones fast. A fast "503, try again" beats a 30 s timeout.
 * Named after ship compartments: one flooded compartment does not sink the ship.
 */
export class BulkheadFullError extends Error {
  constructor() {
    super('Too many concurrent requests');
    this.name = 'BulkheadFullError';
  }
}

export class Bulkhead {
  private readonly maxConcurrent: number;
  private readonly maxQueue: number;
  private running = 0;
  private readonly queue: Array<() => void> = [];

  constructor(opts: { maxConcurrent: number; maxQueue?: number }) {
    this.maxConcurrent = opts.maxConcurrent;
    this.maxQueue = opts.maxQueue ?? 0;
  }

  get inFlight(): number {
    return this.running;
  }

  get queued(): number {
    return this.queue.length;
  }

  async run<T>(fn: () => Promise<T>): Promise<T> {
    if (this.running >= this.maxConcurrent) {
      if (this.queue.length >= this.maxQueue) throw new BulkheadFullError();
      await new Promise<void>((resolve) => this.queue.push(resolve));
    } else {
      this.running++;
    }
    try {
      return await fn();
    } finally {
      const next = this.queue.shift();
      if (next) next();          // hand our slot directly to the next waiter
      else this.running--;
    }
  }
}

/** Run tasks with at most `limit` in flight: the classic p-limit pattern. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const i = next++;
      results[i] = await fn(items[i] as T, i);
    }
  });
  await Promise.all(workers);
  return results;
}
