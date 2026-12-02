import { serveWorker } from "../../src/platform/concurrency/workerPool.js";

await serveWorker<{ n: number; hang?: boolean }, number>(({ n, hang }) => {
  if (hang) for (;;) {} // simulates a stuck CPU-bound task
  let s = 0;
  for (let i = 0; i < n; i++) s += i;
  return s;
});
