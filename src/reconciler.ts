import type { LogFn } from "./logger.js";
import type { SqliteStore } from "./store.js";

export type DeliveryQueue = {
  enqueue(outboxId: number): Promise<boolean>;
};

export type ReconcilerOptions = {
  intervalMs?: number;
  log?: LogFn;
};

export class Reconciler {
  private readonly store: SqliteStore;
  private readonly queue: DeliveryQueue;
  private readonly intervalMs: number;
  private readonly log: LogFn;

  private timer?: NodeJS.Timeout;
  private current: Promise<void> | null = null;

  constructor(
    store: SqliteStore,
    queue: DeliveryQueue,
    { intervalMs = 30000, log = console.log }: ReconcilerOptions = {},
  ) {
    this.store = store;
    this.queue = queue;
    this.intervalMs = intervalMs;
    this.log = log;
  }

  sweep(): Promise<void> {
    if (this.current) return this.current;
    this.current = this.run().finally(() => {
      this.current = null;
    });
    return this.current;
  }

  private async run(): Promise<void> {
    const ids = this.store.listPendingOutboxIds();
    let enqueued = 0;
    let failed = 0;

    for (const id of ids) {
      try {
        const added = await this.queue.enqueue(id);
        if (added) enqueued += 1;
      } catch (err) {
        failed += 1;
        const message = err instanceof Error ? err.message : String(err);
        this.log(`reconcile enqueue failed: ${id} ${message}`, { outboxId: id, error: message });
      }
    }

    if (enqueued > 0 || failed > 0) {
      this.log(`reconcile sweep: pending=${ids.length} enqueued=${enqueued} failed=${failed}`, {
        pending: ids.length,
        enqueued,
        failed,
      });
    }
  }

  start(): void {
    if (this.timer) return;
    void this.sweep();
    this.timer = setInterval(() => void this.sweep(), this.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }
}
