import type { MessengerMessage } from "./types.js";

export type QueuedMessage = MessengerMessage & { receivedAt: number };

export class MessageQueue {
  private readonly items: QueuedMessage[] = [];

  enqueue(msg: QueuedMessage): void {
    this.items.push(msg);
  }

  dequeue(): QueuedMessage | undefined {
    return this.items.shift();
  }

  get size(): number {
    return this.items.length;
  }
}
