import { setTimeout as sleep } from "node:timers/promises";
import type { MessageQueue, QueuedMessage } from "./queue.js";
import type { SqliteStore } from "./store.js";

export type WorkerOptions = {
  delayMs?: number;
  log?: (message: string) => void;
  process?: (job: QueuedMessage) => void | Promise<void>;
  store?: SqliteStore;
};

export class Worker {
  private readonly queue: MessageQueue;
  private readonly delayMs: number;
  private readonly log: (message: string) => void;
  private readonly process?: (job: QueuedMessage) => void | Promise<void>;
  private readonly store?: SqliteStore;

  private running = false;
  private pumping = false;
  private inFlight = false;
  private drainWaiters: Array<() => void> = [];

  constructor(queue: MessageQueue, { delayMs = 0, log = console.log, process, store }: WorkerOptions = {}) {
    this.queue = queue;
    this.delayMs = delayMs;
    this.log = log;
    this.process = process;
    this.store = store;
  }

  async processMessage(job: QueuedMessage): Promise<void> {
    if (this.process) {
      await this.process(job);
      return;
    }
    await sleep(this.delayMs);
    this.log(`worker processed: ${job.mid}`);
  }

  start(): void {
    this.running = true;
    this.kick();
  }

  stop(): void {
    this.running = false;
  }

  kick(): void {
    if (!this.running || this.pumping) return;
    this.pumping = true;
    void this.pump();
  }

  drain(): Promise<void> {
    if (this.queue.size === 0 && !this.inFlight) return Promise.resolve();
    return new Promise((resolve) => this.drainWaiters.push(resolve));
  }

  private async pump(): Promise<void> {
    while (this.running && this.queue.size > 0) {
      const job = this.queue.dequeue();
      if (!job) break;
      this.inFlight = true;
      try {
        await this.processMessage(job);
        this.store?.markProcessed(job.mid);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.log(`worker failed: ${job.mid} ${message}`);
      } finally {
        this.inFlight = false;
      }
    }
    this.pumping = false;
    if (this.queue.size === 0 && !this.inFlight) {
      const waiters = this.drainWaiters;
      this.drainWaiters = [];
      for (const resolve of waiters) resolve();
    }
  }
}
