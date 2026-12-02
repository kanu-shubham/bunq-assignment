import { remainingBudgetMs } from '../context.ts';

/**
 * RETRIES with exponential backoff and FULL JITTER.
 *
 * - Exponential: wait 100, 200, 400 ms... so a struggling server gets room to recover.
 * - Jitter: a random delay between 0 and that cap. Without it, 1,000 clients that failed
 *   together retry together, in synchronized waves ("thundering herd").
 * - Only retry what is safe: network errors, 5xx, 429. Never a 4xx (it will fail again),
 *   and never a non-idempotent request (a POST without an idempotency key could run twice).
 * - Respect the request's deadline: never sleep past the time the caller will wait.
 */
export type RetryOptions = {
  attempts: number;
  baseMs: number;
  maxMs: number;
  isRetryable?: (err: unknown) => boolean;
  random?: () => number;
  sleep?: (ms: number) => Promise<void>;
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void;
};

export function backoffDelay(attempt: number, baseMs: number, maxMs: number, random = Math.random): number {
  const cap = Math.min(maxMs, baseMs * 2 ** (attempt - 1));
  return Math.floor(random() * cap);
}

const defaultSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function retry<T>(fn: (attempt: number) => Promise<T>, opts: RetryOptions): Promise<T> {
  const sleep = opts.sleep ?? defaultSleep;
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn(attempt);
    } catch (err) {
      const retryable = opts.isRetryable ? opts.isRetryable(err) : true;
      if (!retryable || attempt >= opts.attempts) throw err;
      const hinted = (err as { retryAfterMs?: number }).retryAfterMs;
      const delay = hinted ?? backoffDelay(attempt, opts.baseMs, opts.maxMs, opts.random);
      if (delay >= remainingBudgetMs()) throw err; // no time left for another attempt
      opts.onRetry?.(err, attempt, delay);
      await sleep(delay);
    }
  }
}
