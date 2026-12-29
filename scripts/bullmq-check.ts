import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { Redis } from "ioredis";
import { createRedisConnection } from "../src/redis.js";

const HOST = "127.0.0.1";
const PORT = 3000;
const BASE_URL = `http://${HOST}:${PORT}`;
const FAKE_OPENCODE_PORT = Number(process.env.FAKE_OPENCODE_PORT ?? 4197);
const FAKE_OPENCODE_URL = `http://${HOST}:${FAKE_OPENCODE_PORT}`;
const FAKE_GRAPH_PORT = Number(process.env.FAKE_GRAPH_PORT ?? 4198);
const FAKE_GRAPH_URL = `http://${HOST}:${FAKE_GRAPH_PORT}`;
const REDIS_URL = process.env.P7_CHECK_REDIS_URL ?? "redis://127.0.0.1:6379/14";
const VERIFY_TOKEN = "test-verify";
const APP_SECRET = "test-secret";
const PAGE_ACCESS_TOKEN = "test-token";
const SENDER_ID = "USER_1";
const MID = "mid.bullmq.1";

const payload = {
  object: "page",
  entry: [
    {
      id: "PAGE_1",
      time: Date.now(),
      messaging: [
        {
          sender: { id: SENDER_ID },
          recipient: { id: "PAGE_1" },
          timestamp: Date.now(),
          message: { mid: MID, text: "/code hello bullmq" },
        },
      ],
    },
  ],
};

const rawBody = JSON.stringify(payload);
const validSignature =
  "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(rawBody).digest("hex");

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "messenger-bullmq-"));
const dbPath = path.join(dbDir, "data.db");

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type ChildInfo = {
  child: ReturnType<typeof spawn>;
  getStdout: () => string;
  getStderr: () => string;
  exitInfo: () => string | null;
};

function spawnTracked(command: string, args: string[], env: NodeJS.ProcessEnv): ChildInfo {
  const child = spawn(command, args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let stdout = "";
  let stderr = "";
  let exit: string | null = null;
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  child.on("exit", (code, signal) => {
    exit = `code=${code} signal=${signal}`;
  });
  return {
    child,
    getStdout: () => stdout,
    getStderr: () => stderr,
    exitInfo: () => exit,
  };
}

function killChild(child: ReturnType<typeof spawn>, signal: NodeJS.Signals): void {
  if (!child.pid) return;
  try {
    if (process.platform === "win32") child.kill(signal);
    else process.kill(-child.pid, signal);
  } catch {}
}

async function waitForExit(child: ReturnType<typeof spawn>, timeoutMs = 5_000): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for child exit")), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function shutdown(info: ChildInfo): Promise<void> {
  if (info.child.exitCode !== null || info.child.signalCode !== null) return;
  killChild(info.child, "SIGTERM");
  try {
    await waitForExit(info.child);
  } catch {
    killChild(info.child, "SIGKILL");
    await waitForExit(info.child).catch(() => {});
  }
}

async function waitFor(
  check: () => boolean | Promise<boolean>,
  label: string,
  timeoutMs = 15_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function waitForFakeOpenCode(child: ChildInfo): Promise<void> {
  await waitFor(
    async () => {
      try {
        const res = await fetch(`${FAKE_OPENCODE_URL}/session`);
        await res.text();
        return true;
      } catch {
        return false;
      }
    },
    "fake opencode",
  );
}

async function waitForFakeGraph(child: ChildInfo): Promise<void> {
  await waitFor(
    async () => {
      try {
        const res = await fetch(`${FAKE_GRAPH_URL}/__requests`);
        await res.text();
        return res.ok;
      } catch {
        return false;
      }
    },
    "fake graph",
  );
}

async function waitForHealth(srv: ChildInfo): Promise<void> {
  await waitFor(
    async () => {
      if (srv.exitInfo()) throw new Error(`server exited early (${srv.exitInfo()})`);
      try {
        const res = await fetch(`${BASE_URL}/health`);
        await res.text();
        return res.ok;
      } catch {
        return false;
      }
    },
    "server health",
  );
}

type OutboxRow = {
  id: number;
  mid: string;
  recipient_id: string;
  reply_text: string;
  status: string;
  attempts: number;
  sent_at: number | null;
};

function readOutbox(id: string): OutboxRow | undefined {
  if (!fs.existsSync(dbPath)) return undefined;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const row = db
      .prepare(
        "SELECT id, mid, recipient_id, reply_text, status, attempts, sent_at FROM outbox WHERE mid = ?",
      )
      .get(id) as OutboxRow | undefined;
    return row;
  } finally {
    db.close();
  }
}

type GraphRequest = {
  recipient?: { id?: string };
  messaging_type?: string;
  message?: { text?: string };
};

async function getGraphRequests(): Promise<GraphRequest[]> {
  const res = await fetch(`${FAKE_GRAPH_URL}/__requests`);
  return (await res.json()) as GraphRequest[];
}

async function post(signature: string): Promise<number> {
  const res = await fetch(`${BASE_URL}/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": signature,
    },
    body: rawBody,
  });
  await res.text();
  return res.status;
}

async function main(): Promise<void> {
  const admin = createRedisConnection(REDIS_URL);
  admin.on("error", () => {});
  await admin.flushdb();

  const fakeOpenCode = spawnTracked("npx", ["tsx", "scripts/fake-opencode.ts"], {
    ...process.env,
    FAKE_OPENCODE_PORT: String(FAKE_OPENCODE_PORT),
  });
  const fakeGraph = spawnTracked("npx", ["tsx", "scripts/fake-graph.ts"], {
    ...process.env,
    FAKE_GRAPH_PORT: String(FAKE_GRAPH_PORT),
  });
  const srv = spawnTracked("npx", ["tsx", "src/server.ts"], {
    ...process.env,
    VERIFY_TOKEN,
    APP_SECRET,
    DB_PATH: dbPath,
    PAGE_ID: "PAGE_1",
    OWNER_PSID: SENDER_ID,
    OPENCODE_SERVER_PASSWORD: "fake-only",
    OPENCODE_URL: FAKE_OPENCODE_URL,
    PAGE_ACCESS_TOKEN,
    FB_GRAPH_URL: FAKE_GRAPH_URL,
    REDIS_URL,
    OUTBOX_POLL_MS: "50",
    RECONCILE_MS: "10000",
    SEND_BACKOFF_MS: "150",
    SEND_THROTTLE_MS: "1000",
  });

  try {
    await waitForFakeOpenCode(fakeOpenCode);
    await waitForFakeGraph(fakeGraph);
    await waitForHealth(srv);

    await waitFor(
      () =>
        srv.getStdout().includes("messenger sender: bullmq") &&
        srv.getStdout().includes("redis reachable: yes"),
      "bullmq startup logs",
    );
    assert.ok(
      !srv.getStdout().includes("poll sender active"),
      "poll sender is not active when REDIS_URL is set",
    );

    assert.equal(await post(validSignature), 200, "POST must ACK");
    const postAt = Date.now();
    await waitFor(async () => readOutbox(MID)?.status === "sent", "outbox sent via BullMQ", 15_000);
    assert.ok(
      Date.now() - postAt < 3000,
      "producer fast-path enqueues without waiting for the 10s reconciler sweep",
    );
    const sent = readOutbox(MID)!;
    assert.equal(sent.mid, MID);
    assert.equal(sent.recipient_id, SENDER_ID);
    assert.equal(sent.status, "sent");
    assert.notEqual(sent.sent_at, null);
    assert.match(srv.getStdout(), /outbox sent:/, "server logs the BullMQ send");

    const requests = await getGraphRequests();
    assert.equal(requests.length, 1, "exactly one Graph request");
    assert.equal(requests[0].recipient?.id, SENDER_ID);
    assert.equal(requests[0].messaging_type, "RESPONSE");
    assert.equal(requests[0].message?.text, "fake reply");

    assert.equal(await post(validSignature), 200, "replay POST must ACK");
    await sleep(300);
    assert.equal((await getGraphRequests()).length, 1, "replay sends no Graph request");

    killChild(srv.child, "SIGTERM");
    await waitForExit(srv.child, 5_000);
    assert.equal(srv.child.exitCode, 0, "graceful shutdown exits cleanly");

    const deadDbPath = path.join(dbDir, "dead-redis.db");
    const deadSrv = spawnTracked("npx", ["tsx", "src/server.ts"], {
      ...process.env,
      VERIFY_TOKEN,
      APP_SECRET,
      PAGE_ID: "PAGE_1",
      OWNER_PSID: SENDER_ID,
      DB_PATH: deadDbPath,
      PAGE_ACCESS_TOKEN,
      FB_GRAPH_URL: FAKE_GRAPH_URL,
      REDIS_URL: "redis://127.0.0.1:6399",
      RECONCILE_MS: "1000",
    });
    try {
      const started = Date.now();
      await waitForHealth(deadSrv);
      assert.ok(Date.now() - started < 5000, "startup is not blocked by Redis being down");
      await waitFor(
        () => deadSrv.getStdout().includes("redis reachable: no"),
        "redis unreachable probe log",
        5000,
      );
      assert.ok(deadSrv.getStdout().includes("messenger sender: bullmq"));
      killChild(deadSrv.child, "SIGTERM");
      try {
        await waitForExit(deadSrv.child, 5000);
      } catch {
        killChild(deadSrv.child, "SIGKILL");
        await waitForExit(deadSrv.child).catch(() => {});
        throw new Error("server with Redis down did not shut down on SIGTERM");
      }
    } finally {
      if (deadSrv.child.exitCode === null && deadSrv.child.signalCode === null) {
        killChild(deadSrv.child, "SIGKILL");
      }
    }

    console.log("bullmq check ok");
  } finally {
    await shutdown(srv);
    await shutdown(fakeGraph);
    await shutdown(fakeOpenCode);
    await admin.flushdb().catch(() => {});
    await admin.quit().catch(() => {});
    admin.disconnect();
    fs.rmSync(dbDir, { recursive: true, force: true });
  }
}

main()
  .then(() => {
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
