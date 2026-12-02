import { spawn, type ChildProcess } from 'node:child_process';
import { migrate } from './migrate.ts';
import { createTopics } from './create-topics.ts';

/**
 * Local "orchestrator": runs migrations, creates topics, then starts every service
 * as its own process (like separate containers), prefixing their output.
 * Ctrl+C forwards SIGTERM to all of them, which triggers each graceful shutdown.
 */
await migrate();
await createTopics();

const services = ['ledger', 'gateway', 'outbox-relay', 'notifier', 'risk'];
const children: ChildProcess[] = services.map((name) => {
  const child = spawn(process.execPath, [`src/services/${name}/main.ts`], { env: process.env, stdio: ['ignore', 'pipe', 'pipe'] });
  const prefix = `[${name}]`.padEnd(15);
  for (const stream of [child.stdout!, child.stderr!]) {
    stream.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n').filter(Boolean)) console.log(prefix, line);
    });
  }
  child.on('exit', (code) => console.log(prefix, `exited with code ${code}`));
  return child;
});

const stop = () => children.forEach((c) => c.kill('SIGTERM'));
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
