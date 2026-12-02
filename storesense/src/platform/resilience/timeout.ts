import { TimeoutError } from "./errors.js";

/**
 * Run fn with a deadline. fn receives an AbortSignal and SHOULD pass it on
 * (fetch, pg, timers all accept one) so the work actually stops, instead of
 * running on in the background after the caller has given up.
 *
 * Every network call needs a timeout. Without one, a slow dependency makes
 * your requests pile up until memory or sockets run out: the failure spreads
 * upstream. That's how one slow service takes down a whole system.
 */
export async function withTimeout<T>(fn: (signal: AbortSignal) => Promise<T>, ms: number, parent?: AbortSignal): Promise<T> {
  const timeout = AbortSignal.timeout(ms);
  const signal = parent ? AbortSignal.any([parent, timeout]) : timeout;
  try {
    return await Promise.race([
      fn(signal),
      new Promise<never>((_, reject) => signal.addEventListener("abort", () => reject(
        timeout.aborted ? new TimeoutError(`timed out after ${ms} ms`) : signal.reason), { once: true })),
    ]);
  } catch (e) {
    if (timeout.aborted && !(e instanceof TimeoutError)) throw new TimeoutError(`timed out after ${ms} ms`, { cause: e });
    throw e;
  }
}
