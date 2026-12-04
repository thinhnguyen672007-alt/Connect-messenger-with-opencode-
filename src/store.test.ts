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
