process.env.SERVICE_NAME ??= 'ledger';
const { config } = await import('../../lib/config.ts');
const { createPool } = await import('../../lib/db.ts');
const { buildServer } = await import('../../lib/http/server.ts');
const { logger } = await import('../../lib/logger.ts');
const { installShutdownHandlers, onShutdown } = await import('../../lib/shutdown.ts');
const { LedgerService } = await import('./service.ts');
const { registerLedgerRoutes } = await import('./app.ts');

const pool = createPool();
onShutdown('postgres pool', () => pool.end());

const app = buildServer({ readiness: async () => { await pool.query('select 1'); } });
registerLedgerRoutes(app, new LedgerService(pool));
onShutdown('http server', () => app.close()); // stops accepting, waits for in-flight requests

installShutdownHandlers();
await app.listen({ port: config.ledgerPort, host: '0.0.0.0' });
logger.info({ port: config.ledgerPort }, 'ledger listening');
