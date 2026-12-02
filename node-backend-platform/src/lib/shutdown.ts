import { logger } from './logger.ts';

type Hook = { name: string; fn: () => Promise<unknown> | unknown };
const hooks: Hook[] = [];
let shuttingDown = false;

/** Register cleanup in startup order; hooks run in REVERSE order (stop taking traffic first, close the DB last). */
export function onShutdown(name: string, fn: Hook['fn']): void {
  hooks.push({ name, fn });
}

export function isShuttingDown(): boolean {
  return shuttingDown;
}

/**
 * Graceful shutdown on SIGTERM (what Kubernetes and Docker send) and SIGINT (Ctrl+C):
 * stop accepting new work, finish in-flight work, close connections, exit.
 * A hard timeout guarantees the process exits even if a hook hangs.
 */
export function installShutdownHandlers(timeoutMs = 10_000): void {
  const handler = async (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'shutting down');
    const timer = setTimeout(() => {
      logger.error('shutdown timed out, forcing exit');
      process.exit(1);
    }, timeoutMs);
    timer.unref();
    for (const hook of [...hooks].reverse()) {
      try {
        await hook.fn();
        logger.info({ hook: hook.name }, 'closed');
      } catch (err) {
        logger.error({ err, hook: hook.name }, 'shutdown hook failed');
      }
    }
    process.exit(0);
  };
  process.on('SIGTERM', handler);
  process.on('SIGINT', handler);
}
