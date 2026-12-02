import { sleep } from "./errors.js";

export interface RetryOptions {
  retries: number;          // extra attempts after the first
  baseMs?: number;          // first backoff ceiling
  maxMs?: number;           // backoff cap
  isRetryable?: (err: unknown) => boolean;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
  signal?: AbortSignal;
}

/**
 * Exponential backoff with FULL jitter: delay = random(0, min(max, base * 2^attempt)).
 *
 * Why jitter: if 1,000 clients fail at the same moment and all retry after
 * exactly 100 ms, 200 ms, 400 ms..., they hit the recovering service in
 * synchronised waves (thundering herd) and knock it over again. Random delays
 * spread the load. (AWS Architecture Blog, "Exponential Backoff And Jitter".)
 *
 * Only retry what is safe to retry: idempotent operations, and only transient
 * errors (timeouts, 503, connection reset), never 4xx validation errors.
 */
export async function retry<T>(fn: (attempt: number) => Promise<T>, o: RetryOptions): Promise<T> {
  const base = o.baseMs ?? 100, max = o.maxMs ?? 5_000;
  for (let attempt = 0; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      if (attempt >= o.retries || (o.isRetryable && !o.isRetryable(err)) || o.signal?.aborted) throw err;
      const delay = Math.random() * Math.min(max, base * 2 ** attempt);
      o.onRetry?.(err, attempt + 1, delay);
      await sleep(delay, o.signal);
    }
  }
}
