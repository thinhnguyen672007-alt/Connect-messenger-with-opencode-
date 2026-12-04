import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";
import { OpenCodeClient } from "./opencode.js";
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

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

type MessageScript = (res: ServerResponse, text: string) => void;

const deletions: string[] = [];
let sessionCounter = 0;
let messageScript: MessageScript = () => {};

const fake = createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    const url = req.url ?? "";
    if (req.method === "POST" && url === "/session") {
      sendJson(res, 200, { id: `ses_${++sessionCounter}` });
      return;
    }
    const messageMatch = url.match(/^\/session\/([^/]+)\/message$/);
    if (req.method === "POST" && messageMatch) {
      const parsed = JSON.parse(body) as { parts?: Array<{ text?: string }> };
      messageScript(res, parsed.parts?.[0]?.text ?? "");
      return;
    }
    const sessionMatch = url.match(/^\/session\/([^/]+)$/);
    if (req.method === "DELETE" && sessionMatch) {
      deletions.push(sessionMatch[1]);
      sendJson(res, 200, {});
      return;
    }
    sendJson(res, 404, { error: "not found" });
  });
});

await new Promise<void>((resolve) => fake.listen(0, "127.0.0.1", resolve));
const fakeAddress = fake.address();
if (fakeAddress === null || typeof fakeAddress === "string") throw new Error("no port");
const client = new OpenCodeClient(`http://127.0.0.1:${fakeAddress.port}`);

const happyScript: MessageScript = (res) => {
  sendJson(res, 200, {
    info: { finish: "stop", tokens: { total: 42 } },
    parts: [
      { type: "step-start" },
      { type: "reasoning", text: "secret thoughts" },
      { type: "text", text: "fake reply" },
      { type: "step-finish" },
    ],
  });
};

try {
  const successDir = mkdtempSync(join(tmpdir(), "worker-reply-success-"));
  const successDb = openDb(join(successDir, "test.db"));
  const successStore = new SqliteStore(successDb);
  try {
    messageScript = happyScript;
    const successQueue = new MessageQueue();
    successStore.accept(msg("good"));
    successQueue.enqueue(msg("good"));
    const successWorker = new Worker(successQueue, {
      log: () => {},
      client,
      store: successStore,
    });
    successWorker.start();
    await successWorker.drain();

    const rows = successDb
      .prepare("SELECT mid, recipient_id, reply_text, status FROM outbox")
      .all() as Array<{
      mid: string;
      recipient_id: string;
      reply_text: string;
      status: string;
    }>;
    assert.equal(rows.length, 1, "success writes exactly one outbox row");
    assert.equal(rows[0].mid, "good", "outbox row names the message");
    assert.equal(rows[0].recipient_id, "s1", "outbox row records recipient");
    assert.equal(rows[0].reply_text, "fake reply", "outbox row holds fake reply text");
    assert.equal(rows[0].status, "pending", "outbox row starts pending");

    const good = successDb
      .prepare("SELECT processed_at FROM messages WHERE mid = ?")
      .get("good") as { processed_at: number | null };
    assert.notEqual(good.processed_at, null, "success sets processed_at");
    assert.equal(deletions.length, 1, "success deletes the session once");
  } finally {
    successDb.close();
    rmSync(successDir, { recursive: true, force: true });
  }

  const failureDir = mkdtempSync(join(tmpdir(), "worker-reply-failure-"));
  const failureDb = openDb(join(failureDir, "test.db"));
  const failureStore = new SqliteStore(failureDb);
  try {
    messageScript = (res, text) => {
      if (text === "bad") {
        res.writeHead(500);
        res.end();
        return;
      }
      happyScript(res, text);
    };
    const failureQueue = new MessageQueue();
    failureStore.accept(msg("bad"));
    failureStore.accept(msg("after"));
    failureQueue.enqueue(msg("bad"));
    failureQueue.enqueue(msg("after"));
    const failureWorker = new Worker(failureQueue, {
      log: () => {},
      client,
      store: failureStore,
    });
    failureWorker.start();
    await failureWorker.drain();

    const bad = failureDb
      .prepare("SELECT processed_at FROM messages WHERE mid = ?")
      .get("bad") as { processed_at: number | null };
    const after = failureDb
      .prepare("SELECT processed_at FROM messages WHERE mid = ?")
      .get("after") as { processed_at: number | null };
    assert.equal(bad.processed_at, null, "failed job leaves processed_at null");
    assert.notEqual(after.processed_at, null, "following job still completes");

    const rows = failureDb.prepare("SELECT mid FROM outbox").all() as Array<{ mid: string }>;
    assert.equal(rows.length, 1, "failed job writes no outbox row");
    assert.equal(rows[0].mid, "after", "only the successful job lands in outbox");
  } finally {
    failureDb.close();
    rmSync(failureDir, { recursive: true, force: true });
  }

  console.log("worker replies ok");
} finally {
  fake.closeAllConnections();
  await new Promise<void>((resolve) => fake.close(() => resolve()));
}
