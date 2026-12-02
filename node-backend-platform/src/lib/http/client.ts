import { currentContext, remainingBudgetMs } from '../context.ts';
import { downstreamDuration } from '../metrics.ts';
import { CircuitBreaker, CircuitOpenError } from '../resilience/circuitBreaker.ts';
import { retry } from '../resilience/retry.ts';
import { withTimeout } from '../resilience/timeout.ts';

/**
 * A resilient HTTP client for service-to-service calls. Every call gets, in order:
 *   circuit breaker → retry (only when safe) → timeout (capped by the request's deadline)
 * and propagates x-request-id and x-request-deadline so the next service knows
 * who is asking and how long it may take.
 */
export class HttpError extends Error {
  readonly status: number;
  readonly body: unknown;
  readonly retryAfterMs?: number;

  constructor(status: number, body: unknown, retryAfterMs?: number) {
    super(`HTTP ${status}`);
    this.name = 'HttpError';
    this.status = status;
    this.body = body;
    this.retryAfterMs = retryAfterMs;
  }
}

export type CallOptions = {
  method?: string;
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  /** Safe to repeat: GET, or a POST carrying an Idempotency-Key. */
  idempotent?: boolean;
  signal?: AbortSignal;
};

/** Network errors, timeouts, 5xx and 429 may succeed on retry. 4xx will not. */
export function isRetryable(err: unknown): boolean {
  if (err instanceof CircuitOpenError) return false; // the point of an open circuit is to fail fast
  if (err instanceof HttpError) return err.status >= 500 || err.status === 429;
  return true;
}

export class ServiceClient {
  readonly name: string;
  private readonly baseUrl: string;
  readonly breaker: CircuitBreaker;
  private readonly defaultTimeoutMs: number;

  constructor(opts: { name: string; baseUrl: string; timeoutMs?: number; breaker?: CircuitBreaker }) {
    this.name = opts.name;
    this.baseUrl = opts.baseUrl;
    this.defaultTimeoutMs = opts.timeoutMs ?? 1_000;
    this.breaker = opts.breaker ?? new CircuitBreaker({
      name: opts.name,
      // a 4xx means the caller sent something wrong, not that the service is unhealthy
      isFailure: (err) => !(err instanceof HttpError && err.status < 500),
    });
  }

  async call<T>(path: string, opts: CallOptions = {}): Promise<{ status: number; body: T; headers: Headers }> {
    const method = opts.method ?? 'GET';
    const idempotent = opts.idempotent ?? method === 'GET';
    return retry(
      () => this.breaker.execute(() => this.once<T>(path, method, opts)),
      { attempts: idempotent ? 3 : 1, baseMs: 50, maxMs: 500, isRetryable },
    );
  }

  private async once<T>(path: string, method: string, opts: CallOptions) {
    const timeoutMs = Math.min(opts.timeoutMs ?? this.defaultTimeoutMs, remainingBudgetMs());
    const ctx = currentContext();
    const started = performance.now();
    let outcome = 'error';
    try {
      const res = await withTimeout(async (signal) => {
        const response = await fetch(this.baseUrl + path, {
          method,
          signal,
          headers: {
            'content-type': 'application/json',
            ...(ctx ? { 'x-request-id': ctx.requestId } : {}),
            ...(ctx?.deadline ? { 'x-request-deadline': String(ctx.deadline) } : {}),
            ...opts.headers,
          },
          body: opts.body === undefined ? undefined : JSON.stringify(opts.body),
        });
        const text = await response.text();
        return { response, text };
      }, timeoutMs, opts.signal);
      const body = res.text ? JSON.parse(res.text) : undefined;
      outcome = String(res.response.status);
      if (res.response.status >= 500 || res.response.status === 429) {
        const ra = res.response.headers.get('retry-after');
        throw new HttpError(res.response.status, body, ra ? Number(ra) * 1000 : undefined);
      }
      return { status: res.response.status, body: body as T, headers: res.response.headers };
    } finally {
      downstreamDuration.observe({ target: this.name, outcome }, (performance.now() - started) / 1000);
    }
  }
}
