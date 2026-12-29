import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createRedisConnection } from "../src/redis.js";

const HOST = "127.0.0.1";
const PORT = 3000;
const BASE_URL = `http://${HOST}:${PORT}`;
const DEAD_PORT = 3201;
const DEAD_URL = `http://${HOST}:${DEAD_PORT}`;
const FAKE_OPENCODE_PORT = Number(process.env.FAKE_OPENCODE_PORT ?? 4397);
const FAKE_OPENCODE_URL = `http://${HOST}:${FAKE_OPENCODE_PORT}`;
const FAKE_GRAPH_PORT = Number(process.env.FAKE_GRAPH_PORT ?? 4398);
const FAKE_GRAPH_URL = `http://${HOST}:${FAKE_GRAPH_PORT}`;
const REDIS_URL = process.env.P8_CHECK_REDIS_URL ?? "redis://127.0.0.1:6379/12";

const VERIFY_TOKEN = "p8-verify-token-secret";
const APP_SECRET = "p8-super-secret-app-secret";
const PAGE_ACCESS_TOKEN = "p8-super-secret-page-token";
const SENDER_ID = "USER_8";
const MID = "mid.p8.1";

const payload = {
  object: "page",
  entry: [
    {
      id: "PAGE_8",
      time: Date.now(),
      messaging: [
        {
          sender: { id: SENDER_ID },
          recipient: { id: "PAGE_8" },
          timestamp: Date.now(),
          message: { mid: MID, text: "/code hello p8" },
        },
      ],
    },
  ],
};
const rawBody = JSON.stringify(payload);
const validSignature =
  "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(rawBody).digest("hex");

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "messenger-p8-"));
const dbPath = path.join(dbDir, "data.db");

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type ChildInfo = {
  child: ReturnType<typeof spawn>;
  getStdout: () => string;
  getStderr: () => string;
};

function spawnTracked(command: string, args: string[], env: NodeJS.ProcessEnv): ChildInfo {
  const child = spawn(command, args, {
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let stdout = "";
  let stderr = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    stdout += chunk.toString("utf8");
  });
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  return { child, getStdout: () => stdout, getStderr: () => stderr };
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

async function getJson(url: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(url);
  const body = (await res.json()) as Record<string, unknown>;
  return { status: res.status, body };
}

type OutboxRow = { id: number; mid: string; status: string; sent_at: number | null };

function readOutbox(id: string): OutboxRow | undefined {
  if (!fs.existsSync(dbPath)) return undefined;
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    return db
      .prepare("SELECT id, mid, status, sent_at FROM outbox WHERE mid = ?")
      .get(id) as OutboxRow | undefined;
  } finally {
    db.close();
  }
}

function parseJsonLogs(text: string, label: string): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      assert.fail(`non-JSON ${label} line: ${line}`);
    }
    assert.ok(parsed && typeof parsed === "object", `${label} line is an object`);
    const record = parsed as Record<string, unknown>;
    assert.equal(typeof record.ts, "string", "log has ts");
    assert.equal(typeof record.level, "string", "log has level");
    assert.equal(typeof record.msg, "string", "log has msg");
    assert.ok(!Number.isNaN(Date.parse(String(record.ts))), "ts is an ISO date");
    records.push(record);
  }
  return records;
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
    PORT: String(PORT),
    VERIFY_TOKEN,
    APP_SECRET,
    PAGE_ACCESS_TOKEN,
    DB_PATH: dbPath,
    PAGE_ID: "PAGE_8",
    OWNER_PSID: SENDER_ID,
    OPENCODE_SERVER_PASSWORD: "fake-only",
    OPENCODE_URL: FAKE_OPENCODE_URL,
    FB_GRAPH_URL: FAKE_GRAPH_URL,
    REDIS_URL,
    OUTBOX_POLL_MS: "50",
    RECONCILE_MS: "150",
    SEND_BACKOFF_MS: "150",
    SEND_THROTTLE_MS: "1000",
    LOG_LEVEL: "info",
  });

  try {
    await waitFor(
      async () => {
        try {
          await fetch(`${FAKE_OPENCODE_URL}/session`).then((res) => res.text());
          return true;
        } catch {
          return false;
        }
      },
      "fake opencode",
    );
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

    await waitFor(
      async () => {
        try {
          const health = await getJson(`${BASE_URL}/health`);
          return health.status === 200 && health.body.status === "ok";
        } catch {
          return false;
        }
      },
      "health",
    );

    await waitFor(
      async () => {
        try {
          const ready = await getJson(`${BASE_URL}/ready`);
          return ready.status === 200;
        } catch {
          return false;
        }
      },
      "ready",
    );
    const ready = await getJson(`${BASE_URL}/ready`);
    assert.deepEqual(ready.body, {
      ready: true,
      checks: { db: "ok", redis: "ok", sender: "bullmq" },
    });

    const postRes = await fetch(`${BASE_URL}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": validSignature },
      body: rawBody,
    });
    await postRes.text();
    assert.equal(postRes.status, 200, "webhook ACK");

    await waitFor(
      () => readOutbox(MID)?.status === "sent" && srv.getStdout().includes("outbox sent:"),
      "outbox sent",
    );
    const sent = readOutbox(MID)!;
    assert.notEqual(sent.sent_at, null);

    const records = parseJsonLogs(srv.getStdout(), "stdout");
    const trace = records.filter(
      (record) =>
        record.mid === MID ||
        (typeof record.msg === "string" && record.msg.includes(MID)),
    );
    const indexOf = (predicate: (record: Record<string, unknown>) => boolean): number => {
      const index = trace.findIndex(predicate);
      assert.ok(index >= 0, "trace event missing");
      return index;
    };

    const acceptedIndex = indexOf((record) => record.msg === "webhook accepted");
    assert.equal(trace[acceptedIndex].mid, MID, "webhook accepted carries mid");
    assert.equal(trace[acceptedIndex].senderId, SENDER_ID);

    const processedIndex = indexOf(
      (record) => typeof record.msg === "string" && record.msg.startsWith(`worker processed: ${MID}`),
    );
    assert.equal(trace[processedIndex].mid, MID, "worker processed carries mid");
    assert.equal(trace[processedIndex].outboxId, sent.id);

    const replyIndex = indexOf(
      (record) => typeof record.msg === "string" && record.msg.startsWith("opencode reply:"),
    );
    assert.equal(trace[replyIndex].mid, MID, "opencode reply carries mid");
    assert.equal(trace[replyIndex].outboxId, sent.id);

    const sentIndex = indexOf(
      (record) => typeof record.msg === "string" && record.msg.startsWith("outbox sent:"),
    );
    assert.equal(trace[sentIndex].mid, MID, "outbox sent carries mid");
    assert.equal(trace[sentIndex].outboxId, sent.id);

    assert.ok(acceptedIndex < processedIndex, "accepted before processed");
    assert.ok(processedIndex < sentIndex, "processed before sent");

    const summary = records.find((record) => record.msg === "webhook summary");
    assert.ok(summary, "webhook summary log exists");
    assert.equal(summary.received, 1);
    assert.equal(summary.enqueued, 1);
    assert.equal(summary.skipped, 0);

    const graphRequests = (await (
      await fetch(`${FAKE_GRAPH_URL}/__requests`)
    ).json()) as Array<{ recipient?: { id?: string }; message?: { text?: string } }>;
    assert.equal(graphRequests.length, 1, "Graph got one request");
    assert.equal(graphRequests[0].recipient?.id, SENDER_ID);
    assert.equal(graphRequests[0].message?.text, "fake reply");

    const output = srv.getStdout() + srv.getStderr();
    for (const secret of [APP_SECRET, PAGE_ACCESS_TOKEN, VERIFY_TOKEN]) {
      assert.ok(!output.includes(secret), `log output must not leak ${secret}`);
    }

    killChild(srv.child, "SIGTERM");
    await waitForExit(srv.child, 5_000);
    assert.equal(srv.child.exitCode, 0, "graceful shutdown exits cleanly");

    const deadDbPath = path.join(dbDir, "dead-redis.db");
    const deadSrv = spawnTracked("npx", ["tsx", "src/server.ts"], {
      ...process.env,
      PORT: String(DEAD_PORT),
      VERIFY_TOKEN,
      APP_SECRET,
      PAGE_ID: "PAGE_8",
      OWNER_PSID: SENDER_ID,
      PAGE_ACCESS_TOKEN,
      DB_PATH: deadDbPath,
      REDIS_URL: "redis://127.0.0.1:6399",
      RECONCILE_MS: "1000",
      LOG_LEVEL: "info",
    });
    try {
      await waitFor(
        async () => {
          try {
            const health = await getJson(`${DEAD_URL}/health`);
            return health.status === 200 && health.body.status === "ok";
          } catch {
            return false;
          }
        },
        "dead-redis health",
      );
      await waitFor(
        () => deadSrv.getStdout().includes('"msg":"redis reachable: no"'),
        "redis unreachable log",
      );
      const deadReady = await getJson(`${DEAD_URL}/ready`);
      assert.equal(deadReady.status, 503, "/ready is 503 when Redis is down");
      assert.deepEqual(deadReady.body, {
        ready: false,
        checks: { db: "ok", redis: "down", sender: "bullmq" },
      });
      const deadRecords = parseJsonLogs(deadSrv.getStdout(), "dead stdout");
      assert.ok(
        deadRecords.some(
          (record) =>
            typeof record.msg === "string" && record.msg.startsWith("messenger sender: bullmq"),
        ),
      );
      killChild(deadSrv.child, "SIGTERM");
      try {
        await waitForExit(deadSrv.child, 5000);
      } catch {
        killChild(deadSrv.child, "SIGKILL");
        await waitForExit(deadSrv.child).catch(() => {});
        throw new Error("Redis-down server did not shut down on SIGTERM");
      }
    } finally {
      if (deadSrv.child.exitCode === null && deadSrv.child.signalCode === null) {
        killChild(deadSrv.child, "SIGKILL");
      }
    }

    const badConfig = spawnTracked("npx", ["tsx", "src/server.ts"], {
      ...process.env,
      PORT: "3202",
      VERIFY_TOKEN,
      APP_SECRET: "",
      DB_PATH: path.join(dbDir, "bad.db"),
    });
    const badExit = await new Promise<number | null>((resolve) => {
      badConfig.child.on("exit", (code) => resolve(code));
    });
    assert.notEqual(badExit, 0, "invalid config exits non-zero");
    const badRecords = parseJsonLogs(badConfig.getStderr(), "bad config stderr");
    assert.ok(
      badRecords.some(
        (record) =>
          record.level === "error" &&
          typeof record.msg === "string" &&
          record.msg.includes("APP_SECRET"),
      ),
      "config error names APP_SECRET",
    );

    console.log("p8 check ok");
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
