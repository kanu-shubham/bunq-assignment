import { AsyncLocalStorage } from 'node:async_hooks';

/**
 * Request context that follows a request through every await, timer and callback,
 * without passing it as a parameter. Used for the request id in logs and for
 * propagating it to downstream services (distributed tracing in its simplest form).
 */
export type RequestContext = {
  requestId: string;
  /** Epoch ms after which the caller has given up. Downstream calls must not outlive it. */
  deadline?: number;
};

const storage = new AsyncLocalStorage<RequestContext>();

export function runWithContext<T>(ctx: RequestContext, fn: () => T): T {
  return storage.run(ctx, fn);
}

export function currentContext(): RequestContext | undefined {
  return storage.getStore();
}

/** Milliseconds left before the current request's deadline (Infinity if none). */
export function remainingBudgetMs(): number {
  const deadline = storage.getStore()?.deadline;
  return deadline === undefined ? Infinity : Math.max(0, deadline - Date.now());
}
