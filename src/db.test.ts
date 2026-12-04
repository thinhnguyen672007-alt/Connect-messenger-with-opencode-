import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";

const dir = mkdtempSync(join(tmpdir(), "db-test-"));
const dbPath = join(dir, "test.db");
const expectedTables = ["messages", "outbox", "processed_events"];

function tableNames(dbPath: string): string[] {
  const db = openDb(dbPath);
  const rows = db.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all() as Array<{ name: string }>;
  db.close();
  return rows.map((row) => row.name);
}

try {
  const first = openDb(dbPath);
  const firstTables = first.prepare(
    "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
  ).all() as Array<{ name: string }>;
  assert.deepEqual(firstTables.map((row) => row.name), expectedTables, "all tables created");
  first.close();

  assert.deepEqual(tableNames(dbPath), expectedTables, "tables persist after reopen");

  const reopened = openDb(dbPath);
  const version = reopened.prepare("PRAGMA user_version").get() as { user_version: number };
  assert.equal(version.user_version, 1, "user_version persists");
  reopened.close();

  console.log("db ok");
} finally {
  rmSync(dir, { recursive: true, force: true });
}
