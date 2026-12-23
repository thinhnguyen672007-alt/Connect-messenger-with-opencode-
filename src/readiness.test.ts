import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDb } from "./db.js";
import { checkReadiness } from "./readiness.js";
import { SqliteStore } from "./store.js";

const dir = mkdtempSync(join(tmpdir(), "readiness-test-"));
const db = openDb(join(dir, "test.db"));
const store = new SqliteStore(db);

function fakeRedis(options: {
  status: string;
  ping?: () => Promise<unknown>;
}): { redis: { status: string; ping(): Promise<unknown> }; calls: number } {
  const holder = { calls: 0 };
  return {
    get calls() {
      return holder.calls;
    },
    redis: {
      status: options.status,
      async ping() {
        holder.calls += 1;
        if (options.ping) return options.ping();
        return "PONG";
      },
    },
  };
}

try {
  assert.deepEqual(await checkReadiness(store), {
    ready: true,
    checks: { db: "ok", redis: "not_configured", sender: "disabled" },
  });

  const healthy = fakeRedis({ status: "ready" });
  assert.deepEqual(
    await checkReadiness(store, healthy.redis, { sender: "bullmq" }),
    { ready: true, checks: { db: "ok", redis: "ok", sender: "bullmq" } },
  );
  assert.equal(healthy.calls, 1, "ready redis is pinged");

  const notReady = fakeRedis({ status: "reconnecting" });
  const reconnectResult = await checkReadiness(store, notReady.redis, { sender: "bullmq" });
  assert.deepEqual(reconnectResult, {
    ready: false,
    checks: { db: "ok", redis: "down", sender: "bullmq" },
  });
  assert.equal(notReady.calls, 0, "reconnecting redis is not pinged");

  const failing = fakeRedis({
    status: "ready",
    ping: async () => {
      throw new Error("connection closed");
    },
  });
  assert.equal((await checkReadiness(store, failing.redis)).ready, false, "ping failure is down");

  const hanging = fakeRedis({
    status: "ready",
    ping: () => new Promise(() => {}),
  });
  const started = Date.now();
  const timedOut = await checkReadiness(store, hanging.redis, { timeoutMs: 30 });
  assert.equal(timedOut.ready, false, "hanging ping times out as down");
  assert.ok(Date.now() - started < 500, "ping timeout is bounded");

  const brokenStore = {
    get size(): number {
      throw new Error("db broken");
    },
  };
  assert.deepEqual(await checkReadiness(brokenStore, healthy.redis), {
    ready: false,
    checks: { db: "down", redis: "ok", sender: "disabled" },
  });

  console.log("readiness ok");
} finally {
  db.close();
  rmSync(dir, { recursive: true, force: true });
}
