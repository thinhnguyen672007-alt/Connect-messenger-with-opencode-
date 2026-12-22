import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";
import { Reconciler } from "./reconciler.js";
import { SqliteStore } from "./store.js";
import type { MessengerMessage } from "./types.js";

const dir = mkdtempSync(join(tmpdir(), "reconciler-test-"));
const db = openDb(join(dir, "test.db"));
const store = new SqliteStore(db);

function msg(mid: string): MessengerMessage {
  return { senderId: "s1", pageId: "p1", mid, text: "hello", timestamp: 1000 };
}

function seed(mid: string): number {
  assert.equal(store.accept(msg(mid)), true);
  return store.completeWithReply(mid, "s1", `reply ${mid}`);
}

const jobs = new Set<number>();
const calls: number[] = [];
const logs: string[] = [];
let failFor: number | null = null;

const queue = {
  async enqueue(outboxId: number): Promise<boolean> {
    calls.push(outboxId);
    if (failFor === outboxId) throw new Error("redis down");
    if (jobs.has(outboxId)) return false;
    jobs.add(outboxId);
    return true;
  },
};

const reconciler = new Reconciler(store, queue, {
  intervalMs: 25,
  log: (line) => logs.push(line),
});

try {
  const orphanId = seed("orphan");
  await reconciler.sweep();
  assert.equal(jobs.has(orphanId), true, "orphaned pending row gets a job");
  assert.deepEqual(calls, [orphanId], "sweep enqueued the orphan exactly once");

  await reconciler.sweep();
  assert.equal(jobs.size, 1, "already-queued row is not duplicated on the next sweep");
  assert.equal(calls.length, 2, "enqueue was attempted but the queue deduped it");

  const sentId = seed("sent");
  store.markOutboxSent(sentId);
  const failedId = seed("failed");
  store.recordOutboxFailure(failedId, "boom", { terminal: true, maxAttempts: 3 });
  const callsBeforeSkips = calls.length;
  await reconciler.sweep();
  assert.equal(jobs.has(sentId), false, "row no longer pending is skipped");
  assert.equal(jobs.has(failedId), false, "failed row is skipped");
  assert.equal(calls.includes(sentId), false, "sent row does not reach the queue");
  assert.equal(calls.includes(failedId), false, "failed row does not reach the queue");
  assert.deepEqual(
    calls.slice(callsBeforeSkips),
    [orphanId],
    "only the still-pending row is attempted",
  );

  const failId = seed("flaky");
  const okId = seed("ok");
  failFor = failId;
  await reconciler.sweep();
  assert.equal(jobs.has(okId), true, "sweep continues after an enqueue failure");
  assert.ok(
    logs.some((line) => line.startsWith(`reconcile enqueue failed: ${failId}`)),
    "enqueue failure is logged",
  );
  assert.ok(
    logs.some((line) => line.includes("failed=1")),
    "sweep summary counts failures",
  );

  failFor = null;
  const beforeInterval = calls.length;
  reconciler.start();
  await new Promise<void>((resolve) => setTimeout(resolve, 80));
  reconciler.stop();
  assert.ok(calls.length > beforeInterval, "started reconciler sweeps on its interval");
  await new Promise<void>((resolve) => setTimeout(resolve, 60));
  const afterStop = calls.length;
  await new Promise<void>((resolve) => setTimeout(resolve, 60));
  assert.equal(calls.length, afterStop, "stopped reconciler stops sweeping");

  console.log("reconciler ok");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
