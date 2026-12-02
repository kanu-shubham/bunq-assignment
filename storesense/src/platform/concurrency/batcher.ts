/**
 * Group commit: many concurrent callers each add one item and await it; the
 * batcher flushes them together when the batch is full OR maxWaitMs passed,
 * then resolves every caller with the shared outcome.
 *
 * This trades a little latency (at most maxWaitMs) for a lot of throughput:
 * one Kafka produce request or one multi-row INSERT instead of 500. It's how
 * databases commit, how Kafka producers batch (linger.ms), and how you survive
 * a 10x burst. Bounded: once maxPending items are waiting, add() waits too
 * (backpressure propagates to the producer instead of memory growing).
 */
export interface BatcherOptions<T> {
  maxSize: number;
  maxWaitMs: number;
  maxPending?: number;
  flush: (items: T[]) => Promise<void>;
  onFlush?: (size: number, ms: number) => void;
}

interface Pending<T> { item: T; resolve: () => void; reject: (e: unknown) => void }

export class Batcher<T> {
  private buf: Pending<T>[] = [];
  private timer: NodeJS.Timeout | null = null;
  private flushing: Promise<void> = Promise.resolve();
  private spaceWaiters: Array<() => void> = [];
  private inFlightItems = 0;

  constructor(private o: BatcherOptions<T>) {}

  get pending() { return this.buf.length + this.inFlightItems; }

  async add(item: T): Promise<void> {
    while (this.o.maxPending !== undefined && this.pending >= this.o.maxPending) {
      await new Promise<void>(r => this.spaceWaiters.push(r));
    }
    return new Promise<void>((resolve, reject) => {
      this.buf.push({ item, resolve, reject });
      if (this.buf.length >= this.o.maxSize) this.flushNow();
      else if (!this.timer) this.timer = setTimeout(() => this.flushNow(), this.o.maxWaitMs);
    });
  }

  /** Flush whatever is buffered; resolves when everything flushed so far is done. */
  drain(): Promise<void> { this.flushNow(); return this.flushing; }

  private flushNow() {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (!this.buf.length) return;
    const batch = this.buf.splice(0, this.o.maxSize);
    this.inFlightItems += batch.length;
    // Batches are flushed one after another, so order is preserved end to end.
    this.flushing = this.flushing.then(async () => {
      const t0 = performance.now();
      try {
        await this.o.flush(batch.map(p => p.item));
        batch.forEach(p => p.resolve());
      } catch (e) {
        batch.forEach(p => p.reject(e));
      } finally {
        this.inFlightItems -= batch.length;
        this.o.onFlush?.(batch.length, performance.now() - t0);
        this.spaceWaiters.splice(0).forEach(w => w());
      }
    });
    if (this.buf.length) this.flushNow();
  }
}
