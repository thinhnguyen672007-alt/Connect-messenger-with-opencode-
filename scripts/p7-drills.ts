import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Redis } from "ioredis";
import { openDb } from "../src/db.js";
import { MessengerClient } from "../src/messenger.js";
import { createRedisConnection, probeRedis } from "../src/redis.js";
import { Reconciler } from "../src/reconciler.js";
import { SendQueue, sendJobId } from "../src/send-queue.js";
import { OutboxDelivery, SendWorker } from "../src/send-worker.js";
import { SqliteStore } from "../src/store.js";

const REDIS_URL = process.env.P7_REDIS_URL ?? "redis://127.0.0.1:6379/13";
const HOUR = 60 * 60 * 1000;
const BREAKER_LOG =
  "messenger sender paused: Graph 190 invalid access token — fix PAGE_ACCESS_TOKEN and restart";
const TOKEN = "test-token";

const dir = mkdtempSync(join(tmpdir(), "p7-drills-"));
const logs: string[] = [];

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 10_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(25);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json" });
  res.end(JSON.stringify(body));
}

type GraphRequest = {
  recipientId: string;
  text: string;
  at: number;
  token: string | null;
};

const graphRequests: GraphRequest[] = [];
let graphSeq = 0;
let graphHandler: (request: GraphRequest, res: ServerResponse) => void = () => {};

function ok(res: ServerResponse, recipientId: string): void {
  sendJson(res, 200, { recipient_id: recipientId, message_id: `m_${++graphSeq}` });
}

function graphError(res: ServerResponse, status: number, code: number, message: string): void {
  sendJson(res, status, { error: { message, type: "OAuthException", code } });
}

const graphServer = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://127.0.0.1");
  if (req.method !== "POST" || url.pathname !== "/me/messages") {
    sendJson(res, 404, { error: "not found" });
    return;
  }
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  let body: { recipient?: { id?: string }; message?: { text?: string } };
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    sendJson(res, 400, { error: { message: "Invalid JSON" } });
    return;
  }
  const request: GraphRequest = {
    recipientId: body.recipient?.id ?? "",
    text: body.message?.text ?? "",
    at: Date.now(),
    token: (req.headers.authorization?.slice(7) ?? null),
  };
  graphRequests.push(request);
  graphHandler(request, res);
});

await new Promise<void>((resolve) => graphServer.listen(0, "127.0.0.1", resolve));
const graphAddress = graphServer.address();
if (graphAddress === null || typeof graphAddress === "string") throw new Error("no graph port");
const graphBaseUrl = `http://127.0.0.1:${graphAddress.port}`;

const admin = createRedisConnection(REDIS_URL);
admin.on("error", () => {});

let storeSeq = 0;
function newStore(now?: () => number): {
  db: ReturnType<typeof openDb>;
  dbPath: string;
  store: SqliteStore;
} {
  const dbPath = join(dir, `drill-${++storeSeq}.db`);
  const db = openDb(dbPath);
  const store = new SqliteStore(db, now ? { now } : undefined);
  return { db, dbPath, store };
}

function seed(
  store: SqliteStore,
  mid: string,
  senderId: string,
  replyText: string,
  timestamp = Date.now(),
): number {
  assert.equal(
    store.accept({ senderId, pageId: "p1", mid, text: "incoming", timestamp }),
    true,
    `accept ${mid}`,
  );
  return store.completeWithReply(mid, senderId, replyText);
}

type RuntimeOptions = {
  maxAttempts?: number;
  backoffMs?: number;
  throttleMs?: number;
  reconcileMs?: number;
};

type Runtime = {
  conn: Redis;
  queue: SendQueue;
  worker: SendWorker;
  reconciler: Reconciler;
};

async function newRuntime(store: SqliteStore, options: RuntimeOptions = {}): Promise<Runtime> {
  const {
    maxAttempts = 3,
    backoffMs = 100,
    throttleMs = 200,
    reconcileMs = 100,
  } = options;
  const conn = createRedisConnection(REDIS_URL);
  conn.on("error", () => {});
  const log = (line: string): void => {
    logs.push(line);
  };
  const queue = new SendQueue({ connection: conn, maxAttempts, backoffMs });
  const client = new MessengerClient(graphBaseUrl, TOKEN, { timeoutMs: 5000 });
  const delivery = new OutboxDelivery(store, client, {
    maxAttempts,
    pageAccessToken: TOKEN,
    appSecret: "test-secret",
    log,
  });
  const worker = new SendWorker(delivery, queue, { throttleMs, log });
  const reconciler = new Reconciler(store, queue, { intervalMs: reconcileMs, log });
  return { conn, queue, worker, reconciler };
}

async function closeRuntime(runtime: Runtime): Promise<void> {
  runtime.reconciler.stop();
  await runtime.worker.stop();
  await runtime.queue.close();
  const quit = runtime.conn.quit().catch(() => {});
  await Promise.race([quit, sleep(500)]);
  runtime.conn.disconnect();
}

function resetDrill(): void {
  logs.length = 0;
  graphRequests.length = 0;
  graphHandler = () => {};
}

async function main(): Promise<void> {
  await admin.flushdb();
  assert.equal(await probeRedis(REDIS_URL), "yes", "Redis probe succeeds");

  {
    resetDrill();
    await admin.flushdb();
    const { db, store } = newStore();
    try {
      graphHandler = (req, res) => ok(res, req.recipientId);
      const id = seed(store, "drill1", "user-1", "crash-before-enqueue");
      const runtime = await newRuntime(store);
      try {
        await runtime.reconciler.sweep();
        const job = await runtime.queue.queue.getJob(sendJobId(id));
        assert.ok(job, "reconciler enqueues the orphaned pending row");
        assert.equal(await job.getState(), "waiting");
        runtime.worker.start(runtime.conn);
        await waitFor(() => store.getOutboxRow(id)?.status === "sent", "drill1 sent");
        assert.equal(graphRequests.length, 1);
        assert.equal(graphRequests[0].text, "crash-before-enqueue");
        assert.equal(store.getOutboxRow(id)?.attempts, 0);
      } finally {
        await closeRuntime(runtime);
      }
      console.log("drill 1 ok: crash before enqueue recovered by reconciler");
    } finally {
      db.close();
    }
  }

  {
    resetDrill();
    await admin.flushdb();
    const { db, dbPath, store } = newStore();
    try {
      graphHandler = (req, res) => ok(res, req.recipientId);
      const id = seed(store, "drill2", "user-2", "after-200");
      const child = spawn(process.execPath, ["node_modules/tsx/dist/cli.mjs", "scripts/p7-crash-child.ts"], {
        cwd: process.cwd(),
        env: {
          ...process.env,
          DB_PATH: dbPath,
          OUTBOX_ID: String(id),
          FB_GRAPH_URL: graphBaseUrl,
          PAGE_ACCESS_TOKEN: TOKEN,
        },
        stdio: ["ignore", "pipe", "pipe"],
      });
      let childStderr = "";
      child.stderr?.on("data", (chunk: Buffer) => {
        childStderr += chunk.toString("utf8");
      });
      const exit = await new Promise<{ code: number | null; signal: string | null }>((resolve) => {
        child.on("exit", (code, signal) => resolve({ code, signal }));
      });
      assert.ok(
        exit.signal === "SIGKILL" || exit.code === 137 || exit.code === 1 || exit.code !== 0,
        `child must die abruptly, got ${JSON.stringify(exit)} stderr=${childStderr}`,
      );
      assert.equal(graphRequests.length, 1, "first Graph request reached the API");
      assert.equal(store.getOutboxRow(id)?.status, "pending", "SQLite update never happened");
      assert.equal(store.getOutboxRow(id)?.attempts, 0);

      const runtime = await newRuntime(store, { backoffMs: 50 });
      try {
        assert.equal(await runtime.queue.enqueue(id), true, "recovery re-enqueues the row");
        runtime.worker.start(runtime.conn);
        await waitFor(() => store.getOutboxRow(id)?.status === "sent", "drill2 sent");
        const forRow = graphRequests.filter((request) => request.recipientId === "user-2");
        assert.equal(forRow.length, 2, "send repeats once and only once on that mid");
        assert.equal(store.getOutboxRow(id)?.attempts, 0);
      } finally {
        await closeRuntime(runtime);
      }
      console.log("drill 2 ok: SIGKILL after Graph 200 repeats once and converges to sent");
    } finally {
      db.close();
    }
  }

  {
    resetDrill();
    await admin.flushdb();
    const { db, store } = newStore();
    try {
      graphHandler = (req, res) => ok(res, req.recipientId);
      const first = seed(store, "drill3a", "user-3", "first after flush");
      const second = seed(store, "drill3b", "user-4", "second after flush");
      const runtime = await newRuntime(store, { backoffMs: 50, reconcileMs: 60 });
      try {
        assert.equal(await runtime.queue.enqueue(first), true);
        assert.equal(await runtime.queue.enqueue(second), true);
        const waiting = await runtime.queue.queue.getWaiting();
        assert.equal(waiting.length, 2, "two jobs are in Redis before the outage");

        await admin.flushdb();
        assert.ok(!(await runtime.queue.queue.getJob(sendJobId(first))), "job is gone after flush");
        assert.equal(store.getOutboxRow(first)?.status, "pending", "row stays pending during outage");
        assert.equal(store.getOutboxRow(second)?.status, "pending", "row stays pending during outage");

        runtime.worker.start(runtime.conn);
        await runtime.reconciler.sweep();
        await waitFor(
          () =>
            store.getOutboxRow(first)?.status === "sent" &&
            store.getOutboxRow(second)?.status === "sent",
          "drill3 drained",
        );
        assert.equal(graphRequests.length, 2);
        assert.equal(store.listFailedOutbox().length, 0, "outage never marks rows failed");
      } finally {
        await closeRuntime(runtime);
      }
      console.log("drill 3 ok: Redis loss leaves rows pending and reconciler drains them");
    } finally {
      db.close();
    }
  }

  {
    resetDrill();
    await admin.flushdb();
    const { db, store } = newStore();
    try {
      const ids: number[] = [];
      for (let i = 1; i <= 10; i += 1) {
        ids.push(seed(store, `drill4-${i}`, `user-${i}`, `message ${i}`));
      }
      let tokenFixed = false;
      let successes = 0;
      graphHandler = (req, res) => {
        if (!tokenFixed && successes >= 2) {
          graphError(res, 400, 190, "Invalid OAuth access token.");
          return;
        }
        successes += 1;
        ok(res, req.recipientId);
      };

      const firstRuntime = await newRuntime(store, { backoffMs: 80, throttleMs: 150 });
      try {
        for (const id of ids) {
          assert.equal(await firstRuntime.queue.enqueue(id), true);
        }
        firstRuntime.worker.start(firstRuntime.conn);
        await waitFor(
          async () => (await firstRuntime.queue.isPaused()) && graphRequests.length >= 3,
          "drill4 paused on 190",
        );
        await sleep(400);
        assert.equal(graphRequests.length, 3, "jobs 4-10 are never attempted");
        assert.equal(graphRequests[2].recipientId, "user-3", "job 3 is the one that hit 190");
        for (const [index, id] of ids.entries()) {
          const row = store.getOutboxRow(id)!;
          assert.equal(row.attempts, 0, `row ${index + 1} has no recorded attempts`);
          if (index < 2) {
            assert.equal(row.status, "sent", `row ${index + 1} was sent before the halt`);
          } else {
            assert.equal(row.status, "pending", `row ${index + 1} stays pending`);
            assert.equal(row.lastError, null, `row ${index + 1} has no last_error`);
          }
        }
        assert.ok(logs.includes(BREAKER_LOG), "breaker log line is verbatim");
      } finally {
        await closeRuntime(firstRuntime);
      }

      tokenFixed = true;
      const secondRuntime = await newRuntime(store, {
        backoffMs: 80,
        throttleMs: 150,
        reconcileMs: 100,
      });
      try {
        secondRuntime.worker.start(secondRuntime.conn);
        await secondRuntime.queue.resume();
        await secondRuntime.reconciler.sweep();
        await waitFor(
          () => ids.every((id) => store.getOutboxRow(id)?.status === "sent"),
          "drill4 drained after restart",
        );
        assert.equal(await secondRuntime.queue.isPaused(), false);
        for (const id of ids) {
          assert.equal(store.getOutboxRow(id)?.attempts, 0, "all rows still have zero attempts");
        }
        assert.equal(graphRequests.length, 11, "2 ok + 1 halted + 8 recovered requests");
      } finally {
        await closeRuntime(secondRuntime);
      }
      console.log("drill 4 ok: Graph 190 halts on job 3 of 10 and restart drains the queue");
    } finally {
      db.close();
    }
  }

  {
    resetDrill();
    await admin.flushdb();
    const { db, store } = newStore();
    try {
      const timestamp = Date.now() - (24 * HOUR - 1500);
      const id = seed(store, "drill5", "user-5", "windowed", timestamp);
      let first = true;
      graphHandler = (req, res) => {
        if (first) {
          first = false;
          sendJson(res, 500, { error: "boom" });
          return;
        }
        ok(res, req.recipientId);
      };
      const runtime = await newRuntime(store, { backoffMs: 2000, throttleMs: 200, reconcileMs: 100 });
      try {
        await runtime.queue.enqueue(id);
        runtime.worker.start(runtime.conn);
        await waitFor(() => store.getOutboxRow(id)?.status === "failed", "drill5 expired", 10_000);
        const row = store.getOutboxRow(id)!;
        assert.equal(row.lastError, "response_window_expired");
        assert.equal(row.attempts, 1, "expired retry does not add an attempt");
        assert.equal(graphRequests.length, 1, "expired retry makes no API call");
        assert.ok(logs.some((line) => line.startsWith("outbox expired: drill5 ")));
      } finally {
        await closeRuntime(runtime);
      }
      console.log("drill 5 ok: retry past the response window expires at execution time");
    } finally {
      db.close();
    }
  }

  {
    resetDrill();
    await admin.flushdb();
    const { db, store } = newStore();
    try {
      const id = seed(store, "drill6", "user-6", "backoff");
      let attempts = 0;
      graphHandler = (req, res) => {
        attempts += 1;
        if (attempts <= 2) {
          sendJson(res, 500, { error: "boom" });
          return;
        }
        ok(res, req.recipientId);
      };
      const runtime = await newRuntime(store, { backoffMs: 250, throttleMs: 200, reconcileMs: 100 });
      try {
        await runtime.queue.enqueue(id);
        runtime.worker.start(runtime.conn);
        await waitFor(() => store.getOutboxRow(id)?.status === "sent", "drill6 sent", 10_000);
        assert.equal(graphRequests.length, 3, "two failures then success");
        const [a, b, c] = graphRequests.map((request) => request.at);
        assert.ok(b - a >= 220, `first retry gap ${b - a}ms >= base 250ms (tolerance)`);
        assert.ok(c - b >= 450, `second retry gap ${c - b}ms >= 2x base 500ms (tolerance)`);
        const row = store.getOutboxRow(id)!;
        assert.equal(row.status, "sent");
        assert.equal(row.attempts, 2, "two failed attempts are mirrored");
      } finally {
        await closeRuntime(runtime);
      }
      console.log("drill 6 ok: exponential backoff gaps observed and row converges to sent");
    } finally {
      db.close();
    }
  }

  {
    resetDrill();
    await admin.flushdb();
    const { db, dbPath, store } = newStore();
    try {
      const id = seed(store, "drill7", "user-7", "dlq");
      let failing = true;
      graphHandler = (req, res) => {
        if (failing) {
          sendJson(res, 500, { error: "boom" });
          return;
        }
        ok(res, req.recipientId);
      };
      const runtime = await newRuntime(store, { backoffMs: 80, throttleMs: 200, reconcileMs: 100 });
      try {
        await runtime.queue.enqueue(id);
        runtime.worker.start(runtime.conn);
        await waitFor(async () => {
          if (store.getOutboxRow(id)?.status !== "failed") return false;
          const job = await runtime.queue.queue.getJob(sendJobId(id));
          return !!job && (await job.getState()) === "failed";
        }, "drill7 failed");
        const failed = store.getOutboxRow(id)!;
        assert.equal(failed.attempts, 3);
        assert.equal(failed.lastError, "unknown: HTTP 500");
        assert.equal(graphRequests.length, 3);

        const listRun = spawnSync("npx", ["tsx", "scripts/dlq.ts", "list"], {
          cwd: process.cwd(),
          env: { ...process.env, DB_PATH: dbPath },
          encoding: "utf8",
        });
        assert.equal(listRun.status, 0, listRun.stderr);
        assert.ok(listRun.stdout.includes(`"id":${id}`), "dlq list shows row id");
        assert.ok(listRun.stdout.includes(`"mid":"drill7"`), "dlq list shows mid");
        assert.ok(listRun.stdout.includes(`"attempts":3`), "dlq list shows attempts");

        failing = false;
        const requeueRun = spawnSync("npx", ["tsx", "scripts/dlq.ts", "requeue", String(id)], {
          cwd: process.cwd(),
          env: { ...process.env, DB_PATH: dbPath },
          encoding: "utf8",
        });
        assert.equal(requeueRun.status, 0, requeueRun.stderr);
        assert.match(requeueRun.stdout, new RegExp(`requeued outbox row ${id}`));

        const requeued = store.getOutboxRow(id)!;
        assert.equal(requeued.status, "pending");
        assert.equal(requeued.attempts, 0);
        assert.equal(requeued.lastError, null);

        await runtime.reconciler.sweep();
        await waitFor(() => store.getOutboxRow(id)?.status === "sent", "drill7 sent after requeue");
        assert.equal(graphRequests.length, 4, "requeued row sends once more");
        assert.equal(store.getOutboxRow(id)?.attempts, 0);
        assert.equal(store.listFailedOutbox().length, 0);
      } finally {
        await closeRuntime(runtime);
      }
      console.log("drill 7 ok: DLQ list, requeue and recovery send work end to end");
    } finally {
      db.close();
    }
  }

  console.log("p7 drills ok");
}

try {
  await main();
} catch (err) {
  console.error(err);
  process.exitCode = 1;
} finally {
  await admin.quit().catch(() => {});
  admin.disconnect();
  graphServer.closeAllConnections();
  await new Promise<void>((resolve) => graphServer.close(() => resolve()));
  rmSync(dir, { recursive: true, force: true });
}
