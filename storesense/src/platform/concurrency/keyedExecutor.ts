import { Semaphore } from "./semaphore.js";

/**
 * Runs tasks serially PER KEY and in parallel ACROSS keys, with a global cap.
 *
 * This is the Kafka partition model inside one process: events for one device
 * must be handled in order (its state machine depends on it), but there's no
 * reason device A should wait for device B. Same idea as an actor per entity.
 */
export class KeyedExecutor {
  private tails = new Map<string, Promise<unknown>>();
  private sem: Semaphore;

  constructor(concurrency: number) { this.sem = new Semaphore(concurrency); }

  get activeKeys() { return this.tails.size; }

  run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.tails.get(key) ?? Promise.resolve();
    const task = prev.catch(() => {}).then(() => this.sem.run(fn)); // a failed predecessor must not block the key
    this.tails.set(key, task);
    const cleanup = () => { if (this.tails.get(key) === task) this.tails.delete(key); };
    task.then(cleanup, cleanup);
    return task;
  }
}
