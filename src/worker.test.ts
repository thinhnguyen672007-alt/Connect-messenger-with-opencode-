import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";
import { MessageQueue } from "./queue.js";
import type { QueuedMessage } from "./queue.js";
import { SqliteStore } from "./store.js";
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

const dir = mkdtempSync(join(tmpdir(), "worker-test-"));
const db = openDb(join(dir, "test.db"));
const store = new SqliteStore(db);

try {
  const successQueue = new MessageQueue();
  store.accept(msg("good"));
  successQueue.enqueue(msg("good"));
  const successWorker = new Worker(successQueue, {
    log: () => {},
    process: async () => {},
    store,
  });
  successWorker.start();
  await successWorker.drain();

  const good = db
    .prepare("SELECT processed_at FROM messages WHERE mid = ?")
    .get("good") as { processed_at: number | null };
  assert.notEqual(good.processed_at, null, "successful job records processed_at");

  const failureQueue = new MessageQueue();
  store.accept(msg("bad"));
  store.accept(msg("after"));
  failureQueue.enqueue(msg("bad"));
  failureQueue.enqueue(msg("after"));
  const failureWorker = new Worker(failureQueue, {
    log: () => {},
    process: async (job) => {
      if (job.mid === "bad") throw new Error("boom");
    },
    store,
  });
  failureWorker.start();
  await failureWorker.drain();

  const bad = db
    .prepare("SELECT processed_at FROM messages WHERE mid = ?")
    .get("bad") as { processed_at: number | null };
  const after = db
    .prepare("SELECT processed_at FROM messages WHERE mid = ?")
    .get("after") as { processed_at: number | null };
  assert.equal(bad.processed_at, null, "failed job leaves processed_at null");
  assert.notEqual(after.processed_at, null, "following job still completes");

  console.log("worker ok");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
