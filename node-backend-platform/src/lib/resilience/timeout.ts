/**
 * TIMEOUTS: every network call needs one. Without it a slow dependency holds your
 * request, your memory and your connection forever, and the slowness spreads upstream.
 *
 * The function receives an AbortSignal and must pass it on (fetch, pg, etc. accept one),
 * so the work is actually cancelled, not just ignored.
 */
export class TimeoutError extends Error {
  constructor(ms: number) {
    super(`Timed out after ${ms} ms`);
    this.name = 'TimeoutError';
  }
}

export async function withTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  ms: number,
  parent?: AbortSignal,
): Promise<T> {
  const timeoutSignal = AbortSignal.timeout(ms);
  const signal = parent ? AbortSignal.any([parent, timeoutSignal]) : timeoutSignal;
  try {
    return await Promise.race([
      fn(signal),
      new Promise<never>((_, reject) => {
        signal.addEventListener('abort', () => {
          reject(timeoutSignal.aborted ? new TimeoutError(ms) : signal.reason);
        }, { once: true });
      }),
    ]);
  } catch (err) {
    // fetch rejects with its own AbortError/TimeoutError: normalise to ours
    if (timeoutSignal.aborted && !(err instanceof TimeoutError)) throw new TimeoutError(ms);
    throw err;
  }
}
