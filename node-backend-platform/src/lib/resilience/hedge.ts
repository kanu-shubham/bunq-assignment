/**
 * HEDGED REQUESTS: cut tail latency by sending a duplicate request when the first
 * is slower than usual (for example slower than the p95), and taking whichever
 * answers first. The loser is cancelled.
 *
 * Costs a few percent extra load (only slow requests are hedged) and can cut p99
 * dramatically, because tail latency is usually one slow machine, GC pause or
 * packet loss, not every replica being slow. Only for idempotent reads.
 * Described in Google's "The Tail at Scale" (Dean and Barroso, 2013).
 */
export async function hedged<T>(
  fn: (signal: AbortSignal, attempt: number) => Promise<T>,
  opts: { delayMs: number; maxHedges?: number },
): Promise<T> {
  const total = 1 + (opts.maxHedges ?? 1);
  const controllers: AbortController[] = [];
  let failures = 0;
  let lastError: unknown;

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timers: NodeJS.Timeout[] = [];

    const finish = (fnSettle: () => void) => {
      if (settled) return;
      settled = true;
      timers.forEach(clearTimeout);
      controllers.forEach((c) => c.abort());
      fnSettle();
    };

    const launch = (attempt: number) => {
      if (settled) return;
      const controller = new AbortController();
      controllers.push(controller);
      fn(controller.signal, attempt).then(
        (value) => finish(() => resolve(value)),
        (err) => {
          lastError = err;
          failures++;
          if (failures === total) finish(() => reject(lastError));
          else if (failures === controllers.length && controllers.length < total) launch(controllers.length); // all running ones failed fast: hedge now
        },
      );
    };

    launch(0);
    for (let i = 1; i < total; i++) {
      timers.push(setTimeout(() => {
        if (controllers.length <= i) launch(controllers.length);
      }, opts.delayMs * i));
    }
  });
}
