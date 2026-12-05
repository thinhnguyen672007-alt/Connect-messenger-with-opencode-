import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";
import { MessengerError } from "./messenger.js";
import { OutboxSender } from "./sender.js";
import { SqliteStore } from "./store.js";

const BASE = 1_000_000_000_000;
const HOUR = 60 * 60 * 1000;
const dir = mkdtempSync(join(tmpdir(), "sender-test-"));

let now = BASE;
const clock = () => now;

type Call = { recipientId: string; text: string };
const calls: Call[] = [];
let respond: (
  recipientId: string,
  text: string,
) => Promise<{ messageIds: string[]; chunks: number }> = async () => ({
  messageIds: ["m_fake"],
  chunks: 1,
});

const client = {
  async sendText(
    recipientId: string,
    text: string,
  ): Promise<{ messageIds: string[]; chunks: number }> {
    calls.push({ recipientId, text });
    return respond(recipientId, text);
  },
};

function open(name: string): { db: ReturnType<typeof openDb>; store: SqliteStore } {
  const db = openDb(join(dir, `${name}.db`));
  return { db, store: new SqliteStore(db, { now: clock }) };
}

function seed(
  store: SqliteStore,
  mid: string,
  senderId: string,
  replyText: string,
  timestamp = now,
): void {
  assert.equal(
    store.accept({ senderId, pageId: "p1", mid, text: "incoming", timestamp }),
    true,
  );
  store.completeWithReply(mid, senderId, replyText);
}

type OutboxState = {
  status: string;
  attempts: number;
  last_error: string | null;
  sent_at: number | null;
};

function outboxRow(db: ReturnType<typeof openDb>, mid: string): OutboxState {
  return db
    .prepare("SELECT status, attempts, last_error, sent_at FROM outbox WHERE mid = ?")
    .get(mid) as OutboxState;
}

try {
  now = BASE;
  {
    const { db, store } = open("sent");
    seed(store, "m1", "user-1", "hello");
    respond = async () => ({ messageIds: ["m_1"], chunks: 1 });
    const sender = new OutboxSender(store, client, { now: clock, log: () => {} });
    await sender.tick();
    const row = outboxRow(db, "m1");
    assert.equal(row.status, "sent", "successful send marks the row sent");
    assert.notEqual(row.sent_at, null, "successful send stamps sent_at");
    assert.deepEqual(calls, [{ recipientId: "user-1", text: "hello" }]);
    db.close();
  }

  now = BASE;
  calls.length = 0;
  {
    const { db, store } = open("retryable");
    seed(store, "bad", "user-bad", "fail");
    now += 1;
    seed(store, "good", "user-ok", "ok");
    respond = async (recipientId) => {
      if (recipientId === "user-bad") {
        throw new MessengerError("retryable", "network: boom");
      }
      return { messageIds: ["m_ok"], chunks: 1 };
    };
    const sender = new OutboxSender(store, client, { now: clock, log: () => {} });
    await sender.tick();
    const bad = outboxRow(db, "bad");
    assert.equal(bad.status, "pending", "retryable failure stays pending");
    assert.equal(bad.attempts, 1, "retryable failure counts one attempt");
    assert.equal(bad.last_error, "network: boom");
    assert.equal(outboxRow(db, "good").status, "sent", "next row still sends");
    assert.deepEqual(
      calls.map((call) => call.recipientId),
      ["user-bad", "user-ok"],
      "sender attempted both rows",
    );
    db.close();
  }

  now = BASE;
  calls.length = 0;
  {
    const { db, store } = open("permanent");
    seed(store, "m1", "user-1", "bad");
    respond = async () => {
      throw new MessengerError("permanent", "graph:551/0: Person unavailable", 551);
    };
    const sender = new OutboxSender(store, client, { now: clock, log: () => {} });
    await sender.tick();
    const row = outboxRow(db, "m1");
    assert.equal(row.status, "failed", "permanent failure fails the row");
    assert.equal(row.attempts, 1, "permanent failure stops at one attempt");
    assert.equal(calls.length, 1);
    db.close();
  }

  now = BASE;
  calls.length = 0;
  {
    const { db, store } = open("fatal");
    seed(store, "m1", "user-1", "first");
    now += 1;
    seed(store, "m2", "user-2", "second");
    respond = async () => {
      throw new MessengerError("fatal", "graph:190/0: Invalid OAuth access token", 190);
    };
    const sender = new OutboxSender(store, client, { now: clock, log: () => {} });
    await sender.tick();
    const first = outboxRow(db, "m1");
    const second = outboxRow(db, "m2");
    assert.equal(first.attempts, 0, "fatal breaker records no attempt");
    assert.equal(first.status, "pending", "fatal breaker leaves first row pending");
    assert.equal(second.attempts, 0, "second row never attempted");
    assert.equal(second.status, "pending", "second row stays pending");
    assert.deepEqual(calls.map((call) => call.recipientId), ["user-1"]);
    await sender.tick();
    assert.equal(calls.length, 1, "breaker makes the next tick a no-op");
    db.close();
  }

  now = BASE;
  calls.length = 0;
  {
    const { db, store } = open("expired");
    seed(store, "m1", "user-1", "late", now - 25 * HOUR);
    respond = async () => ({ messageIds: ["m_late"], chunks: 1 });
    const sender = new OutboxSender(store, client, { now: clock, log: () => {} });
    await sender.tick();
    const row = outboxRow(db, "m1");
    assert.equal(row.status, "failed", "expired row is failed");
    assert.equal(row.last_error, "response_window_expired");
    assert.equal(row.attempts, 0, "expiry does not increment attempts");
    assert.equal(calls.length, 0, "expired row never calls the client");
    db.close();
  }

  now = BASE;
  calls.length = 0;
  {
    const { db, store } = open("credential");
    seed(store, "m1", "user-1", "leak super-secret-123 here");
    respond = async () => ({ messageIds: ["m_leak"], chunks: 1 });
    const sender = new OutboxSender(store, client, {
      now: clock,
      log: () => {},
      pageAccessToken: "super-secret-123",
    });
    await sender.tick();
    const row = outboxRow(db, "m1");
    assert.equal(row.status, "failed", "credential leak blocked");
    assert.equal(row.last_error, "blocked: reply contained a credential");
    assert.equal(calls.length, 0, "credential leak never calls the client");
    db.close();
  }

  now = BASE;
  calls.length = 0;
  {
    const { db, store } = open("order");
    seed(store, "first", "user-9", "first");
    now += 1;
    seed(store, "second", "user-9", "second");
    respond = async () => ({ messageIds: ["m_order"], chunks: 1 });
    const sender = new OutboxSender(store, client, { now: clock, log: () => {} });
    await sender.tick();
    assert.deepEqual(
      calls.map((call) => call.text),
      ["first", "second"],
      "same recipient receives oldest row first",
    );
    assert.equal(outboxRow(db, "first").status, "sent");
    assert.equal(outboxRow(db, "second").status, "sent");
    db.close();
  }

  now = BASE;
  calls.length = 0;
  {
    const { db, store } = open("throttle");
    seed(store, "m1", "user-1", "first");
    now += 1;
    seed(store, "m2", "user-2", "second");
    respond = async () => {
      throw new MessengerError("retryable", "graph:613/0: rate limited", 613);
    };
    const sender = new OutboxSender(store, client, { now: clock, log: () => {} });
    await sender.tick();
    assert.deepEqual(
      calls.map((call) => call.recipientId),
      ["user-1"],
      "throttle stops the current tick",
    );
    assert.equal(outboxRow(db, "m1").status, "pending", "throttled row stays pending");
    assert.equal(outboxRow(db, "m2").attempts, 0, "second row not attempted");
    db.close();
  }

  now = BASE;
  calls.length = 0;
  {
    const { db, store } = open("orphaned");
    seed(store, "m1", "user-1", "orphan");
    db.prepare("DELETE FROM messages WHERE mid = ?").run("m1");
    respond = async () => ({ messageIds: ["m_orphan"], chunks: 1 });
    const sender = new OutboxSender(store, client, { now: clock, log: () => {} });
    await sender.tick();
    const row = outboxRow(db, "m1");
    assert.equal(row.status, "failed", "orphaned row is expired");
    assert.equal(row.last_error, "response_window_expired");
    assert.equal(calls.length, 0, "orphaned row never calls the client");
    db.close();
  }

  console.log("sender ok");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
