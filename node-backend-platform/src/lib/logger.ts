import pino from 'pino';
import { config } from './config.ts';
import { currentContext } from './context.ts';

/**
 * Structured JSON logs. Every line automatically carries the current request id,
 * so one request can be followed across services by searching for its id.
 */
export const logger = pino({
  level: config.logLevel,
  base: { service: process.env.SERVICE_NAME ?? 'unknown' },
  mixin() {
    const ctx = currentContext();
    return ctx ? { requestId: ctx.requestId } : {};
  },
  redact: ['req.headers.authorization', 'req.headers["x-api-key"]'],
});
