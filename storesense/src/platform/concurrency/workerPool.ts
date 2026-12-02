import { Worker, type TransferListItem } from "node:worker_threads";
import { OverloadedError, TimeoutError } from "../resilience/errors.js";

/**
 * A pool of worker threads for CPU-heavy work.
 *
 * Node's event loop is single-threaded: 200 ms of math on it means 200 ms
 * where NO request on this process is served. Worker threads run JS in
 * parallel on other cores; the main thread just posts a message and awaits.
 * Rule of thumb: I/O-bound -> async on the main thread; CPU-bound -> workers.
 *
 * Features a real pool needs: bounded queue (backpressure), per-task timeout
 * (a stuck task gets its worker terminated and replaced), crash recovery.
 */
interface Task { id: number; payload: unknown; transfer?: TransferListItem[]; resolve: (v: unknown) => void; reject: (e: unknown) => void; timer?: NodeJS.Timeout }
interface Slot { worker: Worker; task: Task | null }

export interface WorkerPoolOptions { size: number; taskTimeoutMs?: number; maxQueue?: number }

export class WorkerPool<In, Out> {
  private slots: Slot[] = [];
  private queue: Task[] = [];
  private seq = 0;
  private closed = false;
  completed = 0;
  failed = 0;

  constructor(private file: URL, private o: WorkerPoolOptions) {
    for (let i = 0; i < o.size; i++) this.slots.push(this.spawn());
  }

  get queued() { return this.queue.length; }
  get busy() { return this.slots.filter(s => s.task).length; }

  /** transfer: ArrayBuffers to move (zero-copy) instead of clone; the caller can't use them afterwards. */
  run(payload: In, transfer?: TransferListItem[]): Promise<Out> {
    if (this.closed) return Promise.reject(new Error("pool closed"));
    if (this.queue.length >= (this.o.maxQueue ?? Infinity)) return Promise.reject(new OverloadedError("worker pool queue full"));
    return new Promise<Out>((resolve, reject) => {
      this.queue.push({ id: ++this.seq, payload, transfer, resolve: resolve as (v: unknown) => void, reject });
      this.dispatch();
    });
  }

  async close() {
    this.closed = true;
    this.queue.splice(0).forEach(t => t.reject(new Error("pool closed")));
    await Promise.all(this.slots.map(s => s.worker.terminate()));
  }

  private spawn(): Slot {
    // TypeScript workers in dev: load them through tsx, like the main process.
    const isTs = this.file.pathname.endsWith(".ts");
    const worker = new Worker(this.file, isTs ? { execArgv: ["--import", "tsx"] } : {});
    const slot: Slot = { worker, task: null };
    worker.on("message", (msg: { id: number; ok: boolean; result?: unknown; error?: string }) => {
      const t = slot.task;
      if (!t || t.id !== msg.id) return;
      clearTimeout(t.timer);
      slot.task = null;
      if (msg.ok) { this.completed++; t.resolve(msg.result); } else { this.failed++; t.reject(new Error(msg.error)); }
      this.dispatch();
    });
    worker.on("error", err => this.replace(slot, err));
    worker.on("exit", code => { if (!this.closed && code !== 0) this.replace(slot, new Error(`worker exited with code ${code}`)); });
    return slot;
  }

  private replace(slot: Slot, err: unknown) {
    if (slot.task) { clearTimeout(slot.task.timer); this.failed++; slot.task.reject(err); slot.task = null; }
    const i = this.slots.indexOf(slot);
    if (i < 0 || this.closed) return;
    void slot.worker.terminate();
    this.slots[i] = this.spawn();
    this.dispatch();
  }

  private dispatch() {
    for (const slot of this.slots) {
      if (slot.task || !this.queue.length) continue;
      const t = this.queue.shift()!;
      slot.task = t;
      if (this.o.taskTimeoutMs) t.timer = setTimeout(() => this.replace(slot, new TimeoutError(`task ${t.id} exceeded ${this.o.taskTimeoutMs} ms`)), this.o.taskTimeoutMs);
      slot.worker.postMessage({ id: t.id, payload: t.payload }, t.transfer ?? []);
    }
  }
}

/** Helper for the worker side: `serveWorker(payload => compute(payload))`. */
export async function serveWorker<In, Out>(handler: (payload: In) => Out | Promise<Out>) {
  const { parentPort } = await import("node:worker_threads");
  if (!parentPort) throw new Error("serveWorker must run inside a worker thread");
  parentPort.on("message", async (msg: { id: number; payload: In }) => {
    try { parentPort.postMessage({ id: msg.id, ok: true, result: await handler(msg.payload) }); }
    catch (e) { parentPort.postMessage({ id: msg.id, ok: false, error: e instanceof Error ? e.message : String(e) }); }
  });
}
