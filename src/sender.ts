import type { LogFn } from "./logger.js";
import { MessengerError, type MessengerClient } from "./messenger.js";
import type { OutboxRow, SqliteStore } from "./store.js";

const WINDOW_MS = 24 * 60 * 60 * 1000;
const THROTTLE_MS = 60 * 1000;
const BREAKER_LOG =
  "messenger sender paused: Graph 190 invalid access token — fix PAGE_ACCESS_TOKEN and restart";

export type OutboxSenderOptions = {
  pollMs?: number;
  maxAttempts?: number;
  batchSize?: number;
  log?: LogFn;
  now?: () => number;
  pageAccessToken?: string;
  appSecret?: string;
};

type SenderClient = Pick<MessengerClient, "sendText">;

export class OutboxSender {
  private readonly store: SqliteStore;
  private readonly client: SenderClient;
  private readonly pollMs: number;
  private readonly maxAttempts: number;
  private readonly batchSize: number;
  private readonly log: LogFn;
  private readonly now: () => number;
  private readonly pageAccessToken?: string;
  private readonly appSecret?: string;

  private interval?: NodeJS.Timeout;
  private currentTick: Promise<void> | null = null;
  private breakerTripped = false;
  private throttleUntil = 0;

  constructor(
    store: SqliteStore,
    client: SenderClient,
    {
      pollMs = 1000,
      maxAttempts = 3,
      batchSize = 10,
      log = console.log,
      now = Date.now,
      pageAccessToken,
      appSecret,
    }: OutboxSenderOptions = {},
  ) {
    this.store = store;
    this.client = client;
    this.pollMs = pollMs;
    this.maxAttempts = maxAttempts;
    this.batchSize = batchSize;
    this.log = log;
    this.now = now;
    this.pageAccessToken = pageAccessToken;
    this.appSecret = appSecret;
  }

  start(): void {
    if (this.interval) return;
    void this.tick();
    this.interval = setInterval(() => void this.tick(), this.pollMs);
    this.interval.unref?.();
  }

  async stop(): Promise<void> {
    if (this.interval) {
      clearInterval(this.interval);
      this.interval = undefined;
    }
    if (this.currentTick) await this.currentTick;
  }

  tick(): Promise<void> {
    if (this.currentTick) return this.currentTick;
    this.currentTick = this.run().finally(() => {
      this.currentTick = null;
    });
    return this.currentTick;
  }

  private async run(): Promise<void> {
    if (this.breakerTripped) return;
    if (this.now() < this.throttleUntil) return;

    const rows = this.store.listPendingOutbox(this.batchSize);
    for (const row of rows) {
      if (this.breakerTripped) return;

      if (this.containsCredential(row.replyText)) {
        const lastError = "blocked: reply contained a credential";
        const result = this.store.recordOutboxFailure(row.id, lastError, {
          terminal: true,
          maxAttempts: this.maxAttempts,
        });
        this.logFailure(row, result, lastError);
        continue;
      }

      if (row.sourceTimestamp === null || this.now() > row.sourceTimestamp + WINDOW_MS) {
        this.store.markOutboxExpired(row.id);
        this.log(`outbox expired: ${row.mid} response window closed`, {
          mid: row.mid,
          outboxId: row.id,
        });
        continue;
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
      } catch (err) {
        const error =
          err instanceof MessengerError
            ? err
            : new MessengerError(
                "retryable",
                `unknown: ${err instanceof Error ? err.message : String(err)}`,
              );

        if (error.bucket === "fatal") {
          this.breakerTripped = true;
          this.log(BREAKER_LOG, { graphCode: 190 });
          return;
        }

        const result = this.store.recordOutboxFailure(row.id, error.lastError, {
          terminal: error.bucket === "permanent",
          maxAttempts: this.maxAttempts,
        });
        this.logFailure(row, result, error.lastError);

        if (error.graphCode === 4 || error.graphCode === 613) {
          this.throttleUntil = this.now() + THROTTLE_MS;
          return;
        }
      }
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
