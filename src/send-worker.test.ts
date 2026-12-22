import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";
import { MessengerClient, MessengerError } from "./messenger.js";
import { OutboxDelivery, SendWorker } from "./send-worker.js";
import type { DeliveryClient } from "./send-worker.js";
import { SqliteStore } from "./store.js";

const BASE = 1_000_000_000_000;
const HOUR = 60 * 60 * 1000;
const dir = mkdtempSync(join(tmpdir(), "send-worker-test-"));

let now = BASE;
const clock = () => now;

type Call = { recipientId: string; text: string };
type SendResult = { messageIds: string[]; chunks: number };
type Respond = (recipientId: string, text: string) => Promise<SendResult>;

const calls: Call[] = [];
const logs: string[] = [];
const log = (line: string) => logs.push(line);

let respond: Respond = async () => ({ messageIds: ["m_fake"], chunks: 1 });
const fakeClient: DeliveryClient = {
  async sendText(recipientId: string, text: string): Promise<SendResult> {
    calls.push({ recipientId, text });
    return respond(recipientId, text);
  },
};

let dbCounter = 0;
function openStore(name: string): { db: ReturnType<typeof openDb>; store: SqliteStore } {
  const db = openDb(join(dir, `${name}-${++dbCounter}.db`));
  return { db, store: new SqliteStore(db, { now: clock }) };
}

function seed(
  store: SqliteStore,
  mid: string,
  senderId: string,
  replyText: string,
  timestamp = now,
): number {
  assert.equal(
    store.accept({ senderId, pageId: "p1", mid, text: "incoming", timestamp }),
    true,
  );
  return store.completeWithReply(mid, senderId, replyText);
}

type OutboxState = {
  status: string;
  attempts: number;
  last_error: string | null;
  sent_at: number | null;
};

function outboxRow(db: ReturnType<typeof openDb>, id: number): OutboxState {
  return db
    .prepare("SELECT status, attempts, last_error, sent_at FROM outbox WHERE id = ?")
    .get(id) as OutboxState;
}

function reset(): void {
  calls.length = 0;
  logs.length = 0;
}

const BREAKER_LOG =
  "messenger sender paused: Graph 190 invalid access token — fix PAGE_ACCESS_TOKEN and restart";

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

type FakeQueue = {
  calls: string[];
  pause(): Promise<void>;
  resume(): Promise<void>;
};

function fakeQueue(): FakeQueue {
  const queueCalls: string[] = [];
  return {
    calls: queueCalls,
    async pause() {
      queueCalls.push("pause");
    },
    async resume() {
      queueCalls.push("resume");
    },
  };
}

try {
  reset();
  {
    const { db, store } = openStore("happy");
    const id = seed(store, "m1", "user-1", "hello");
    respond = async () => ({ messageIds: ["m_1"], chunks: 1 });
    const delivery = new OutboxDelivery(store, fakeClient, { now: clock, log });
    assert.deepEqual(await delivery.deliver(id), { action: "complete" });
    const row = outboxRow(db, id);
    assert.equal(row.status, "sent", "successful send marks the row sent");
    assert.equal(row.sent_at, now, "successful send stamps sent_at");
    assert.deepEqual(calls, [{ recipientId: "user-1", text: "hello" }]);
    assert.ok(logs.some((line) => line.startsWith("outbox sent: ")), "success is logged");
    assert.deepEqual(await delivery.deliver(id), { action: "complete" });
    assert.equal(calls.length, 1, "non-pending row is a no-op");
    db.close();
  }

  reset();
  {
    const { db, store } = openStore("retry");
    const id = seed(store, "m1", "user-1", "fail");
    respond = async () => {
      throw new MessengerError("retryable", "network: boom");
    };
    const delivery = new OutboxDelivery(store, fakeClient, { now: clock, log });
    assert.deepEqual(await delivery.deliver(id), { action: "retry", error: "network: boom" });
    let row = outboxRow(db, id);
    assert.equal(row.status, "pending", "retryable failure stays pending");
    assert.equal(row.attempts, 1, "retryable failure mirrors one attempt");
    assert.equal(row.last_error, "network: boom");
    assert.ok(logs.some((line) => line.startsWith("outbox send failed: ")));

    await delivery.deliver(id);
    await delivery.deliver(id);
    row = outboxRow(db, id);
    assert.equal(row.status, "failed", "attempt cap fails the row");
    assert.equal(row.attempts, 3, "every failed attempt is mirrored");
    assert.equal(calls.length, 3);
    db.close();
  }

  reset();
  {
    const { db, store } = openStore("permanent");
    const id = seed(store, "m1", "user-1", "bad");
    respond = async () => {
      throw new MessengerError("permanent", "graph:551/0: Person unavailable", 551);
    };
    const delivery = new OutboxDelivery(store, fakeClient, { now: clock, log });
    assert.deepEqual(await delivery.deliver(id), { action: "complete" });
    const row = outboxRow(db, id);
    assert.equal(row.status, "failed", "permanent failure fails the row");
    assert.equal(row.attempts, 1, "permanent failure stops at one attempt");
    assert.equal(calls.length, 1);
    db.close();
  }

  reset();
  {
    const { db, store } = openStore("fatal");
    const id = seed(store, "m1", "user-1", "first");
    respond = async () => {
      throw new MessengerError("fatal", "graph:190/0: Invalid OAuth access token", 190);
    };
    const delivery = new OutboxDelivery(store, fakeClient, { now: clock, log });
    assert.deepEqual(await delivery.deliver(id), {
      action: "fatal",
      error: "graph:190/0: Invalid OAuth access token",
    });
    const row = outboxRow(db, id);
    assert.equal(row.attempts, 0, "fatal breaker records no attempt");
    assert.equal(row.status, "pending", "fatal breaker leaves the row pending");
    assert.equal(row.last_error, null, "fatal breaker records no error on the row");
    assert.ok(logs.includes(BREAKER_LOG), "breaker log line is preserved verbatim");
    assert.equal(calls.length, 1);
    db.close();
  }

  reset();
  {
    const { db, store } = openStore("expired");
    const id = seed(store, "m1", "user-1", "late", now - 25 * HOUR);
    respond = async () => ({ messageIds: ["m_late"], chunks: 1 });
    const delivery = new OutboxDelivery(store, fakeClient, { now: clock, log });
    assert.deepEqual(await delivery.deliver(id), { action: "complete" });
    const row = outboxRow(db, id);
    assert.equal(row.status, "failed", "expired row is failed");
    assert.equal(row.last_error, "response_window_expired");
    assert.equal(row.attempts, 0, "expiry does not increment attempts");
    assert.equal(calls.length, 0, "expired row never calls the client");
    assert.ok(logs.some((line) => line.startsWith("outbox expired: m1 ")));
    db.close();
  }

  reset();
  {
    const { db, store } = openStore("window-retry");
    const ts = now - (24 * HOUR - 60_000);
    const id = seed(store, "m-window", "user-1", "windowed", ts);
    let mode: "fail" | "ok" = "fail";
    respond = async () => {
      if (mode === "fail") throw new MessengerError("retryable", "network: boom");
      return { messageIds: ["m_ok"], chunks: 1 };
    };
    const delivery = new OutboxDelivery(store, fakeClient, { now: clock, log });
    assert.equal((await delivery.deliver(id)).action, "retry");
    assert.equal(outboxRow(db, id).attempts, 1);
    now += 2 * 60_000;
    mode = "ok";
    assert.deepEqual(await delivery.deliver(id), { action: "complete" });
    const row = outboxRow(db, id);
    assert.equal(row.status, "failed", "retry after the window is refused");
    assert.equal(row.last_error, "response_window_expired");
    assert.equal(row.attempts, 1, "expired retry does not count an attempt");
    assert.equal(calls.length, 1, "expired retry makes no API call");
    db.close();
  }

  reset();
  {
    const { db, store } = openStore("credential");
    const id = seed(store, "m1", "user-1", "leak super-secret-123 here");
    respond = async () => ({ messageIds: ["m_leak"], chunks: 1 });
    const delivery = new OutboxDelivery(store, fakeClient, {
      now: clock,
      log,
      pageAccessToken: "super-secret-123",
    });
    assert.deepEqual(await delivery.deliver(id), { action: "complete" });
    const row = outboxRow(db, id);
    assert.equal(row.status, "failed", "credential leak blocked");
    assert.equal(row.last_error, "blocked: reply contained a credential");
    assert.equal(calls.length, 0, "credential leak never calls the client");
    db.close();
  }

  reset();
  {
    const { db, store } = openStore("orphaned");
    const id = seed(store, "m1", "user-1", "orphan");
    db.prepare("DELETE FROM messages WHERE mid = ?").run("m1");
    respond = async () => ({ messageIds: ["m_orphan"], chunks: 1 });
    const delivery = new OutboxDelivery(store, fakeClient, { now: clock, log });
    assert.deepEqual(await delivery.deliver(id), { action: "complete" });
    const row = outboxRow(db, id);
    assert.equal(row.status, "failed", "orphaned row is expired");
    assert.equal(row.last_error, "response_window_expired");
    assert.equal(calls.length, 0, "orphaned row never calls the client");
    db.close();
  }

  reset();
  {
    const { db, store } = openStore("throttle");
    const id = seed(store, "m1", "user-throttle", "slow");
    respond = async () => {
      throw new MessengerError("retryable", "graph:613/0: rate limited", 613);
    };
    const queue = fakeQueue();
    const delivery = new OutboxDelivery(store, fakeClient, { now: clock, log });
    const worker = new SendWorker(delivery, queue, { throttleMs: 25, log });
    await assert.rejects(
      () => worker.handle({ v: 1, outboxId: id }),
      /graph:613\/0: rate limited/,
    );
    assert.deepEqual(queue.calls, ["pause"], "throttle pauses the queue");
    const row = outboxRow(db, id);
    assert.equal(row.status, "pending", "throttled row stays pending");
    assert.equal(row.attempts, 1, "throttle mirrors one attempt like Phase 6");
    assert.equal(row.last_error, "graph:613/0: rate limited");
    await sleep(60);
    assert.deepEqual(queue.calls, ["pause", "resume"], "queue auto-resumes after throttle window");
    await worker.stop();
    db.close();
  }

  reset();
  {
    const { db, store } = openStore("fatal-queue");
    const throttleId = seed(store, "throttled", "user-1", "slow");
    const fatalId = seed(store, "fatal-2", "user-2", "bad-token");
    respond = async (recipientId) => {
      if (recipientId === "user-1") {
        throw new MessengerError("retryable", "graph:4/0: rate limited", 4);
      }
      throw new MessengerError("fatal", "graph:190/0: Invalid OAuth access token", 190);
    };
    const queue = fakeQueue();
    const delivery = new OutboxDelivery(store, fakeClient, { now: clock, log });
    const worker = new SendWorker(delivery, queue, { throttleMs: 30, log });
    await assert.rejects(() => worker.handle({ v: 1, outboxId: throttleId }));
    await worker.handle({ v: 1, outboxId: fatalId });
    const fatalRow = outboxRow(db, fatalId);
    assert.equal(fatalRow.attempts, 0, "fatal halt leaves the row untouched");
    assert.equal(fatalRow.status, "pending");
    assert.ok(logs.includes(BREAKER_LOG), "fatal halt logs the breaker line");
    await sleep(60);
    assert.deepEqual(queue.calls, ["pause", "pause"], "fatal pause clears any throttle resume timer");
    await worker.stop();
    db.close();
  }

  reset();
  {
    const { db, store } = openStore("invalid");
    const queue = fakeQueue();
    const delivery = new OutboxDelivery(store, fakeClient, { now: clock, log });
    const worker = new SendWorker(delivery, queue, { throttleMs: 25, log });
    await assert.rejects(() => worker.handle({ v: 2, outboxId: 1 }), /invalid send job payload/);
    await assert.rejects(() => worker.handle(null), /invalid send job payload/);
    db.close();
  }

  const TOKEN = "test-page-token-abc123";
  type RecordedRequest = {
    recipient: string | undefined;
    text: string | undefined;
  };
  const requests: RecordedRequest[] = [];
  let httpRespond: (res: ServerResponse) => void = () => {};

  function send(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }

  const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as {
      recipient?: { id?: string };
      message?: { text?: string };
    };
    requests.push({ recipient: body.recipient?.id, text: body.message?.text });
    httpRespond(res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const baseUrl = `http://127.0.0.1:${address.port}`;

  try {
    reset();
    requests.length = 0;
    {
      const { db, store } = openStore("http-split");
      const longText = Array.from({ length: 500 }, (_, i) => `word${i}`).join(" ");
      const id = seed(store, "m-split", "user-1", longText);
      httpRespond = (res) => send(res, 200, { message_id: `m_${requests.length}` });
      const client = new MessengerClient(baseUrl, TOKEN);
      const delivery = new OutboxDelivery(store, client, { now: clock, log });
      assert.deepEqual(await delivery.deliver(id), { action: "complete" });
      const row = outboxRow(db, id);
      assert.equal(row.status, "sent", "split reply is marked sent");
      assert.ok(requests.length >= 2, "long reply is split into chunks");
      for (const request of requests) {
        const length = Array.from(request.text ?? "").length;
        assert.ok(length > 0 && length <= 1900, `chunk length ${length}`);
      }
      assert.equal(requests.map((r) => r.text).join(" "), longText, "split preserves content");
      db.close();
    }

    reset();
    requests.length = 0;
    {
      const { db, store } = openStore("http-no-message-id");
      const id = seed(store, "m-no-id", "user-1", "hello");
      httpRespond = (res) => send(res, 200, { recipient_id: "user-1" });
      const client = new MessengerClient(baseUrl, TOKEN);
      const delivery = new OutboxDelivery(store, client, { now: clock, log });
      assert.equal((await delivery.deliver(id)).action, "retry");
      const row = outboxRow(db, id);
      assert.equal(row.status, "pending", "200 without message_id is not marked sent");
      assert.equal(row.attempts, 1);
      assert.equal(row.last_error, "unknown: 200 without message_id");
      assert.equal(requests.length, 1);
      db.close();
    }

    reset();
    requests.length = 0;
    for (const [name, text] of [
      ["whitespace", "   \n\t "],
      ["empty", ""],
    ] as const) {
      const { db, store } = openStore(`http-${name}`);
      const id = seed(store, `m-${name}`, "user-1", text);
      httpRespond = (res) => send(res, 200, { message_id: "m_never" });
      const client = new MessengerClient(baseUrl, TOKEN);
      const delivery = new OutboxDelivery(store, client, { now: clock, log });
      assert.deepEqual(await delivery.deliver(id), { action: "complete" });
      const row = outboxRow(db, id);
      assert.equal(row.status, "failed", `${name} reply is failed, never falsely sent`);
      assert.equal(row.last_error, "unknown: empty message text");
      db.close();
    }
    assert.equal(requests.length, 0, "empty or whitespace reply makes no Graph request");

    console.log("send-worker ok");
  } finally {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
