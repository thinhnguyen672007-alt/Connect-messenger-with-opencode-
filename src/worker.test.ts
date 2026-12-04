import assert from "node:assert/strict";
import { MessageQueue } from "./queue.js";
import type { QueuedMessage } from "./queue.js";
import { Worker } from "./worker.js";

function msg(mid: string): QueuedMessage {
  return { senderId: "s1", pageId: "p1", mid, text: mid, timestamp: 0, receivedAt: 0 };
}

const logs: string[] = [];
const queue = new MessageQueue();
const worker = new Worker(queue, { delayMs: 20, log: (line) => logs.push(line) });

queue.enqueue(msg("m1"));
queue.enqueue(msg("m2"));
queue.enqueue(msg("m3"));

worker.start();
await worker.drain();

assert.deepEqual(logs, [
  "worker processed: m1",
  "worker processed: m2",
  "worker processed: m3",
]);
assert.equal(queue.size, 0, "queue is drained");

const events: string[] = [];
const errors: string[] = [];
const failingQueue = new MessageQueue();
const failing = new Worker(failingQueue, {
  log: (line) => {
    if (line.startsWith("worker failed:")) errors.push(line);
  },
  process: async (job) => {
    if (job.mid === "bad") throw new Error("boom");
    events.push(job.mid);
  },
});

failingQueue.enqueue(msg("bad"));
failingQueue.enqueue(msg("m2"));

failing.start();
await failing.drain();

assert.equal(errors.length, 1, "thrown job is logged once");
assert.ok(errors[0].includes("worker failed: bad boom"), "failure log names the mid and error");
assert.deepEqual(events, ["m2"], "job after the failure still processes");
assert.equal(failingQueue.size, 0, "queue drained after failure");

console.log("worker ok");
