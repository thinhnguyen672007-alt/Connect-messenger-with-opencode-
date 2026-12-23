import { Worker as BullWorker } from "bullmq";
import type { ConnectionOptions, WorkerOptions } from "bullmq";
import type { LogFn } from "./logger.js";
import { MessengerError } from "./messenger.js";
import type { MessengerClient } from "./messenger.js";
import { isSendJobData, SEND_QUEUE_NAME } from "./send-queue.js";
import type { OutboxRow, SqliteStore } from "./store.js";

const WINDOW_MS = 24 * 60 * 60 * 1000;
const BREAKER_LOG =
  "messenger sender paused: Graph 190 invalid access token — fix PAGE_ACCESS_TOKEN and restart";

export type DeliveryClient = Pick<MessengerClient, "sendText">;

export type DeliveryDecision =
  | { action: "complete" }
  | { action: "retry"; error: string }
  | { action: "throttle"; error: string }
  | { action: "fatal"; error: string };

export type OutboxDeliveryOptions = {
  maxAttempts?: number;
  log?: LogFn;
  now?: () => number;
  pageAccessToken?: string;
  appSecret?: string;
};

export class OutboxDelivery {
  private readonly store: SqliteStore;
  private readonly client: DeliveryClient;
  private readonly maxAttempts: number;
  private readonly log: LogFn;
  private readonly now: () => number;
  private readonly pageAccessToken?: string;
  private readonly appSecret?: string;

  constructor(
    store: SqliteStore,
    client: DeliveryClient,
    {
      maxAttempts = 3,
      log = console.log,
      now = Date.now,
      pageAccessToken,
      appSecret,
    }: OutboxDeliveryOptions = {},
  ) {
    this.store = store;
    this.client = client;
    this.maxAttempts = maxAttempts;
    this.log = log;
    this.now = now;
    this.pageAccessToken = pageAccessToken;
    this.appSecret = appSecret;
  }

  async deliver(outboxId: number): Promise<DeliveryDecision> {
    const row = this.store.getOutboxRow(outboxId);
    if (!row || row.status !== "pending") return { action: "complete" };

    if (this.containsCredential(row.replyText)) {
      const lastError = "blocked: reply contained a credential";
      const result = this.store.recordOutboxFailure(row.id, lastError, {
        terminal: true,
        maxAttempts: this.maxAttempts,
      });
      this.logFailure(row, result, lastError);
      return { action: "complete" };
    }

    if (row.sourceTimestamp === null || this.now() > row.sourceTimestamp + WINDOW_MS) {
      this.store.markOutboxExpired(row.id);
      this.log(`outbox expired: ${row.mid} response window closed`, {
        mid: row.mid,
        outboxId: row.id,
      });
      return { action: "complete" };
    }

    const startedAt = this.now();
    try {
      const result = await this.client.sendText(row.recipientId, row.replyText);
      this.store.markOutboxSent(row.id);
      const latencyMs = this.now() - startedAt;
      this.log(
        `outbox sent: ${JSON.stringify({
          id: row.id,
          mid: row.mid,
          recipientId: row.recipientId,
          messageIds: result.messageIds,
          chunks: result.chunks,
          latencyMs,
        })}`,
        {
          mid: row.mid,
          outboxId: row.id,
          recipientId: row.recipientId,
          chunks: result.chunks,
          latencyMs,
        },
      );
      return { action: "complete" };
    } catch (err) {
      const error =
        err instanceof MessengerError
          ? err
          : new MessengerError(
              "retryable",
              `unknown: ${err instanceof Error ? err.message : String(err)}`,
            );

      if (error.bucket === "fatal") {
        this.log(BREAKER_LOG, { graphCode: 190 });
        return { action: "fatal", error: error.lastError };
      }

      const result = this.store.recordOutboxFailure(row.id, error.lastError, {
        terminal: error.bucket === "permanent",
        maxAttempts: this.maxAttempts,
      });
      this.logFailure(row, result, error.lastError);

      if (error.bucket === "permanent") return { action: "complete" };
      if (error.graphCode === 4 || error.graphCode === 613) {
        return { action: "throttle", error: error.lastError };
      }
      return { action: "retry", error: error.lastError };
    }
  }

  private containsCredential(text: string): boolean {
    const token = this.pageAccessToken;
    const secret = this.appSecret;
    return (!!token && text.includes(token)) || (!!secret && text.includes(secret));
  }

  private logFailure(
    row: OutboxRow,
    result: { attempts: number; status: string },
    error: string,
  ): void {
    this.log(
      `outbox send failed: ${JSON.stringify({
        id: row.id,
        mid: row.mid,
        attempts: result.attempts,
        status: result.status,
        error,
      })}`,
      {
        mid: row.mid,
        outboxId: row.id,
        attempts: result.attempts,
        status: result.status,
        error,
      },
    );
  }
}

export type SendQueueControl = {
  pause(): Promise<void>;
  resume(): Promise<void>;
};

export type SendWorkerOptions = {
  throttleMs?: number;
  log?: LogFn;
};

export class SendWorker {
  private readonly delivery: OutboxDelivery;
  private readonly queue: SendQueueControl;
  private readonly throttleMs: number;
  private readonly log: LogFn;

  private resumeTimer?: NodeJS.Timeout;
  private bull?: BullWorker;

  constructor(
    delivery: OutboxDelivery,
    queue: SendQueueControl,
    { throttleMs = 60000, log = console.log }: SendWorkerOptions = {},
  ) {
    this.delivery = delivery;
    this.queue = queue;
    this.throttleMs = throttleMs;
    this.log = log;
  }

  async handle(data: unknown): Promise<void> {
    if (!isSendJobData(data)) {
      throw new Error("invalid send job payload");
    }

    const decision = await this.delivery.deliver(data.outboxId);
    switch (decision.action) {
      case "complete":
        return;
      case "retry":
        throw new Error(decision.error);
      case "throttle":
        await this.pauseForThrottle();
        throw new Error(decision.error);
      case "fatal":
        await this.pauseForFatal();
        return;
    }
  }

  private async pauseForThrottle(): Promise<void> {
    await this.queue.pause();
    if (this.resumeTimer) clearTimeout(this.resumeTimer);
    this.resumeTimer = setTimeout(() => {
      this.resumeTimer = undefined;
      void this.queue.resume().catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        this.log(`queue resume failed: ${message}`, { error: message });
      });
    }, this.throttleMs);
    this.resumeTimer.unref?.();
  }

  private async pauseForFatal(): Promise<void> {
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = undefined;
    }
    await this.queue.pause();
  }

  start(
    connection: ConnectionOptions,
    options: Omit<Partial<WorkerOptions>, "connection"> = {},
  ): void {
    if (this.bull) return;
    this.bull = new BullWorker(
      SEND_QUEUE_NAME,
      (job) => this.handle(job.data),
      {
        concurrency: 1,
        ...options,
        connection,
      },
    );
    this.bull.on("error", (err) => {
      const message = err instanceof Error ? err.message : String(err);
      this.log(`send worker error: ${message}`, { error: message });
    });
  }

  async stop(): Promise<void> {
    if (this.resumeTimer) {
      clearTimeout(this.resumeTimer);
      this.resumeTimer = undefined;
    }
    if (this.bull) {
      await this.bull.close();
      this.bull = undefined;
    }
  }
}
