import assert from "node:assert/strict";
import { MessageQueue } from "./queue.js";
import type { QueuedMessage } from "./queue.js";

function msg(mid: string): QueuedMessage {
  return { senderId: "s1", pageId: "p1", mid, text: mid, timestamp: 0, receivedAt: 0 };
}

const queue = new MessageQueue();

assert.equal(queue.size, 0, "new queue is empty");
assert.equal(queue.dequeue(), undefined, "dequeue on empty returns undefined");

queue.enqueue(msg("m1"));
assert.equal(queue.size, 1, "size tracks enqueue");
queue.enqueue(msg("m2"));
queue.enqueue(msg("m3"));
assert.equal(queue.size, 3, "size tracks multiple enqueues");

assert.equal(queue.dequeue()?.mid, "m1", "FIFO first");
assert.equal(queue.size, 2, "size tracks dequeue");
assert.equal(queue.dequeue()?.mid, "m2", "FIFO second");
assert.equal(queue.dequeue()?.mid, "m3", "FIFO third");
assert.equal(queue.size, 0, "size back to zero");
assert.equal(queue.dequeue(), undefined, "dequeue on drained queue returns undefined");

console.log("queue ok");
