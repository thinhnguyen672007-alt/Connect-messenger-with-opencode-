import { setTimeout as sleep } from "node:timers/promises";
import type { MessageQueue, QueuedMessage } from "./queue.js";
import type { SqliteStore } from "./store.js";
import type { OpenCodeClient } from "./opencode.js";

export type WorkerOptions = {
  delayMs?: number;
  log?: (message: string) => void;
  process?: (job: QueuedMessage) => void | Promise<void>;
  store?: SqliteStore;
  client?: OpenCodeClient;
};

export class Worker {
  private readonly queue: MessageQueue;
  private readonly delayMs: number;
  private readonly log: (message: string) => void;
  private readonly process?: (job: QueuedMessage) => void | Promise<void>;
  private readonly store?: SqliteStore;
  private readonly client?: OpenCodeClient;

  private running = false;
  private pumping = false;
  private inFlight = false;
  private drainWaiters: Array<() => void> = [];

  constructor(
    queue: MessageQueue,
    { delayMs = 0, log = console.log, process, store, client }: WorkerOptions = {},
  ) {
    this.queue = queue;
    this.delayMs = delayMs;
    this.log = log;
    this.process = process;
    this.store = store;
    this.client = client;
  }

  async processMessage(job: QueuedMessage): Promise<boolean> {
    if (this.process) {
      await this.process(job);
      return false;
    }
    if (this.client) {
      const reply = await this.client.generateReply(job.text);
      this.store!.completeWithReply(job.mid, job.senderId, reply.replyText);
      this.log(`worker processed: ${job.mid}`);
      this.log(
        `opencode reply: ${JSON.stringify({
          mid: job.mid,
          sessionId: reply.sessionId,
          finish: reply.finish,
          tokens: reply.tokens,
          latencyMs: reply.latencyMs,
        })}`,
      );
      return true;
    }
    await sleep(this.delayMs);
    this.log(`worker processed: ${job.mid}`);
    return false;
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
        const completed = await this.processMessage(job);
        if (!completed) this.store?.markProcessed(job.mid);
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
