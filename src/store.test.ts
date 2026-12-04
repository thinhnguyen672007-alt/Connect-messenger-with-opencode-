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

function message(mid: string, text = "hello"): MessengerMessage {
  return { senderId: "s1", pageId: "p1", mid, text, timestamp: 1000 };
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

  const fresh = db
    .prepare("SELECT COUNT(*) AS count FROM messages WHERE mid = ?")
    .get("m1") as { count: number };
  assert.equal(fresh.count, 1, "expired mid gets a fresh messages row");
  assert.equal(reopened.size, 2, "only live processed events remain");

  db.close();
  console.log("store ok");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
