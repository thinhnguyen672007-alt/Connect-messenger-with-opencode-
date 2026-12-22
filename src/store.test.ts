import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";
import { SqliteStore } from "./store.js";
import type { MessengerMessage } from "./types.js";

const HOUR = 60 * 60 * 1000;
const dir = mkdtempSync(join(tmpdir(), "store-test-"));
const dbPath = join(dir, "test.db");

function message(
  mid: string,
  text = "hello",
  overrides: Partial<MessengerMessage> = {},
): MessengerMessage {
  return { senderId: "s1", pageId: "p1", mid, text, timestamp: 1000, ...overrides };
}

let now = 0;
const clock = () => now;

try {
  let db = openDb(dbPath);
  const store = new SqliteStore(db, { now: clock });

  assert.equal(store.accept(message("m1")), true, "first accept is new");
  assert.equal(store.accept(message("m1")), false, "duplicate rejected");

  const rows = db
    .prepare("SELECT COUNT(*) AS count FROM messages WHERE mid = ?")
    .get("m1") as { count: number };
  assert.equal(rows.count, 1, "duplicate keeps exactly one messages row");
  assert.equal(store.size, 1, "one processed event stored");
  assert.equal(store.countUnprocessed(), 1, "accepted message is unprocessed");

  store.markProcessed("m1");
  assert.equal(store.countUnprocessed(), 0, "markProcessed clears unprocessed");
  const processed = db
    .prepare("SELECT processed_at FROM messages WHERE mid = ?")
    .get("m1") as { processed_at: number };
  assert.equal(processed.processed_at, 0, "markProcessed stamps the clock");

  assert.equal(store.accept(message("m3")), true, "accept m3 for completion");
  store.completeWithReply("m3", "s1", "reply text");
  assert.equal(store.countUnprocessed(), 0, "completeWithReply clears unprocessed");

  const outboxRows = db
    .prepare(
      "SELECT mid, recipient_id, reply_text, status, attempts FROM outbox WHERE mid = ?",
    )
    .all("m3") as {
    mid: string;
    recipient_id: string;
    reply_text: string;
    status: string;
    attempts: number;
  }[];
  assert.equal(outboxRows.length, 1, "completeWithReply inserts exactly one outbox row");
  assert.equal(outboxRows[0].recipient_id, "s1", "outbox row carries recipient");
  assert.equal(outboxRows[0].reply_text, "reply text", "outbox row carries reply text");
  assert.equal(outboxRows[0].status, "pending", "outbox row is pending");
  assert.equal(outboxRows[0].attempts, 0, "outbox row attempts is 0");

  const completed = db
    .prepare("SELECT processed_at FROM messages WHERE mid = ?")
    .get("m3") as { processed_at: number };
  assert.equal(completed.processed_at, 0, "completeWithReply stamps processed_at");

  assert.throws(() => store.completeWithReply("m3", "s1", "again"), /UNIQUE/);
  const afterDuplicate = db
    .prepare("SELECT COUNT(*) AS count FROM outbox WHERE mid = ?")
    .get("m3") as { count: number };
  assert.equal(afterDuplicate.count, 1, "duplicate completion leaves one outbox row");
  assert.equal(store.countUnprocessed(), 0, "duplicate completion leaves processed_at set");

  db.close();

  db = openDb(dbPath);
  const reopened = new SqliteStore(db, { now: clock });
  assert.equal(reopened.accept(message("m1")), false, "duplicate survives reopen");

  now = 24 * HOUR + 1;
  assert.equal(reopened.accept(message("m2")), true, "new mid accepted past prune threshold");
  assert.equal(reopened.accept(message("m1")), true, "pruned mid accepts again");

  db.prepare("DELETE FROM outbox WHERE mid = ?").run("m3");

  const fresh = db
    .prepare("SELECT COUNT(*) AS count FROM messages WHERE mid = ?")
    .get("m1") as { count: number };
  assert.equal(fresh.count, 1, "expired mid gets a fresh messages row");
  assert.equal(reopened.size, 2, "only live processed events remain");

  const seedBase = now;
  const seedOutbox = (
    mid: string,
    senderId: string,
    timestamp: number,
    offset: number,
  ): number => {
    now = seedBase + offset;
    assert.equal(
      reopened.accept(message(mid, "hello", { senderId, timestamp })),
      true,
      `accept ${mid}`,
    );
    const insertedId = reopened.completeWithReply(mid, senderId, `reply ${mid}`);
    const row = db
      .prepare("SELECT id FROM outbox WHERE mid = ?")
      .get(mid) as { id: number };
    assert.equal(insertedId, row.id, `completeWithReply returns the outbox id for ${mid}`);
    return row.id;
  };

  const sentId = seedOutbox("o1", "user-a", 111, 1);
  const retryId = seedOutbox("o2", "user-b", 222, 2);
  const capId = seedOutbox("o3", "user-c", 333, 3);
  const terminalId = seedOutbox("o4", "user-d", 444, 4);

  const pending = reopened.listPendingOutbox(10);
  assert.deepEqual(
    pending.map((row) => row.mid),
    ["o1", "o2", "o3", "o4"],
    "pending outbox is oldest first",
  );
  assert.deepEqual(
    pending.map((row) => row.sourceTimestamp),
    [111, 222, 333, 444],
    "source timestamp is joined from messages",
  );
  assert.deepEqual(
    pending.map((row) => row.recipientId),
    ["user-a", "user-b", "user-c", "user-d"],
    "recipient matches the message sender",
  );
  for (const row of pending) {
    const sender = db
      .prepare("SELECT sender_id FROM messages WHERE mid = ?")
      .get(row.mid) as { sender_id: string };
    assert.equal(row.recipientId, sender.sender_id, `recipient joins for ${row.mid}`);
  }

  const sentAt = now;
  reopened.markOutboxSent(sentId);
  const sentRow = db
    .prepare("SELECT status, sent_at FROM outbox WHERE id = ?")
    .get(sentId) as { status: string; sent_at: number | null };
  assert.equal(sentRow.status, "sent", "markOutboxSent marks the row sent");
  assert.equal(sentRow.sent_at, sentAt, "markOutboxSent stamps sent_at");
  assert.deepEqual(
    reopened.listPendingOutbox(10).map((row) => row.id),
    [retryId, capId, terminalId],
    "sent row leaves the pending list",
  );

  const retry = reopened.recordOutboxFailure(retryId, "network: boom", {
    terminal: false,
    maxAttempts: 3,
  });
  assert.deepEqual(retry, { attempts: 1, status: "pending" });
  const retryRow = db
    .prepare("SELECT status, attempts, last_error FROM outbox WHERE id = ?")
    .get(retryId) as { status: string; attempts: number; last_error: string };
  assert.equal(retryRow.status, "pending", "retryable failure stays pending");
  assert.equal(retryRow.attempts, 1, "retryable failure counts one attempt");
  assert.equal(retryRow.last_error, "network: boom");

  reopened.markOutboxExpired(retryId);
  const expiredRow = db
    .prepare("SELECT status, attempts, last_error FROM outbox WHERE id = ?")
    .get(retryId) as { status: string; attempts: number; last_error: string };
  assert.equal(expiredRow.status, "failed", "expired row is failed");
  assert.equal(expiredRow.attempts, 1, "expiry leaves attempts unchanged");
  assert.equal(expiredRow.last_error, "response_window_expired");

  let capResult = { attempts: 0, status: "pending" };
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    capResult = reopened.recordOutboxFailure(capId, "network: fail", {
      terminal: false,
      maxAttempts: 3,
    });
    assert.equal(capResult.attempts, attempt);
    assert.equal(capResult.status, attempt < 3 ? "pending" : "failed");
  }
  const capRow = db
    .prepare("SELECT status, attempts FROM outbox WHERE id = ?")
    .get(capId) as { status: string; attempts: number };
  assert.equal(capRow.status, "failed", "attempt cap fails the row");
  assert.equal(capRow.attempts, 3, "attempt cap records every attempt");

  const terminal = reopened.recordOutboxFailure(terminalId, "graph:551/0: bad", {
    terminal: true,
    maxAttempts: 3,
  });
  assert.deepEqual(terminal, { attempts: 1, status: "failed" });
  const terminalRow = db
    .prepare("SELECT status, attempts FROM outbox WHERE id = ?")
    .get(terminalId) as { status: string; attempts: number };
  assert.equal(terminalRow.status, "failed", "terminal failure is failed");
  assert.equal(terminalRow.attempts, 1, "terminal failure stops at one attempt");

  assert.deepEqual(
    reopened.listPendingOutbox(10).map((row) => row.mid),
    [],
    "no seeded outbox rows stay pending",
  );

  now = seedBase + 50;
  assert.equal(reopened.accept(message("o5", "hello", { senderId: "user-e", timestamp: 555 })), true);
  const extraId = reopened.completeWithReply("o5", "user-e", "reply o5");
  assert.deepEqual(
    reopened.listPendingOutboxIds(),
    [extraId],
    "pending ids lists pending rows only",
  );
  const extraRow = reopened.getOutboxRow(extraId);
  assert.equal(extraRow?.mid, "o5", "getOutboxRow returns the row");
  assert.equal(extraRow?.sourceTimestamp, 555, "getOutboxRow joins source timestamp");
  assert.equal(extraRow?.replyText, "reply o5", "getOutboxRow returns reply text");
  assert.equal(reopened.getOutboxRow(999999), undefined, "missing outbox row returns undefined");

  reopened.markOutboxExpired(extraId);
  assert.deepEqual(reopened.listPendingOutboxIds(), [], "expired row leaves pending ids");
  const failed = reopened.listFailedOutbox();
  assert.deepEqual(
    failed.map((row) => row.mid),
    ["o2", "o3", "o4", "o5"],
    "failed listing returns failed rows in id order",
  );
  assert.equal(failed.at(-1)?.lastError, "response_window_expired");

  assert.equal(reopened.requeueOutbox(sentId), false, "requeue refuses a non-failed row");
  assert.equal(reopened.requeueOutbox(999999), false, "requeue refuses a missing row");
  assert.equal(reopened.requeueOutbox(extraId), true, "requeue resets a failed row");
  const requeued = reopened.getOutboxRow(extraId);
  assert.equal(requeued?.status, "pending", "requeued row is pending");
  assert.equal(requeued?.attempts, 0, "requeued row resets attempts");
  assert.equal(requeued?.lastError, null, "requeued row clears last_error");
  assert.deepEqual(reopened.listPendingOutboxIds(), [extraId], "requeued row is pending again");

  db.close();
  console.log("store ok");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
