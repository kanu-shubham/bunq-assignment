export class TimeoutError extends Error { override name = "TimeoutError"; }
export class BreakerOpenError extends Error { override name = "BreakerOpenError"; }
export class OverloadedError extends Error { override name = "OverloadedError"; }

/** A promise-based sleep that wakes early (and rejects) if the signal aborts. */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => { signal?.removeEventListener("abort", onAbort); resolve(); }, ms);
    const onAbort = () => { clearTimeout(t); reject(signal!.reason); };
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
