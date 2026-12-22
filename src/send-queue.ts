import { Queue } from "bullmq";
import type { ConnectionOptions } from "bullmq";

export const SEND_QUEUE_NAME = "messenger.send";
export const SEND_JOB_NAME = "send";
export const SEND_JOB_VERSION = 1;

export type SendJobData = {
  v: typeof SEND_JOB_VERSION;
  outboxId: number;
};

export function sendJobId(outboxId: number): string {
  return `send-${outboxId}`;
}

export function isSendJobData(value: unknown): value is SendJobData {
  if (!value || typeof value !== "object") return false;
  const data = value as { v?: unknown; outboxId?: unknown };
  return data.v === SEND_JOB_VERSION && Number.isInteger(data.outboxId) && Number(data.outboxId) > 0;
}

export type SendQueueOptions = {
  connection: ConnectionOptions;
  maxAttempts: number;
  backoffMs: number;
};

export class SendQueue {
  readonly queue: Queue<SendJobData>;

  constructor({ connection, maxAttempts, backoffMs }: SendQueueOptions) {
    this.queue = new Queue<SendJobData>(SEND_QUEUE_NAME, {
      connection,
      defaultJobOptions: {
        attempts: maxAttempts,
        backoff: { type: "exponential", delay: backoffMs },
        removeOnComplete: true,
        removeOnFail: false,
      },
    });
  }

  async enqueue(outboxId: number): Promise<boolean> {
    const jobId = sendJobId(outboxId);
    const existing = await this.queue.getJob(jobId);
    if (existing) {
      const state = await existing.getState();
      if (state !== "completed" && state !== "failed") return false;
      await existing.remove();
    }
    await this.queue.add(SEND_JOB_NAME, { v: SEND_JOB_VERSION, outboxId }, { jobId });
    return true;
  }

  async pause(): Promise<void> {
    await this.queue.pause();
  }

  async resume(): Promise<void> {
    await this.queue.resume();
  }

  async isPaused(): Promise<boolean> {
    return this.queue.isPaused();
  }

  async close(): Promise<void> {
    await this.queue.close();
  }
}
