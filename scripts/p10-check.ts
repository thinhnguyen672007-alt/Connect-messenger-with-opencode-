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
const LOCAL_URL = `http://${HOST}:${PORT}`;
const GATEWAY_URL = (process.env.P10_GATEWAY_URL ?? `http://${HOST}:9080`).replace(/\/+$/, "");
const FAKE_OPENCODE_PORT = Number(process.env.FAKE_OPENCODE_PORT ?? 4497);
const FAKE_OPENCODE_URL = `http://${HOST}:${FAKE_OPENCODE_PORT}`;
const FAKE_GRAPH_PORT = Number(process.env.FAKE_GRAPH_PORT ?? 4498);
const FAKE_GRAPH_URL = `http://${HOST}:${FAKE_GRAPH_PORT}`;
const REDIS_URL = process.env.P10_CHECK_REDIS_URL ?? "redis://127.0.0.1:6379/11";

const VERIFY_TOKEN = "p10-verify-token";
const APP_SECRET = "p10-secret";
const PAGE_ACCESS_TOKEN = "p10-page-token";
const SENDER_ID = "USER_10";
const MID = "mid.p10.1";

const payload = {
  object: "page",
  entry: [
    {
      id: "PAGE_10",
      time: Date.now(),
      messaging: [
        {
          sender: { id: SENDER_ID },
          recipient: { id: "PAGE_10" },
          timestamp: Date.now(),
          message: { mid: MID, text: "/code hello p10" },
        },
      ],
    },
  ],
};
const rawBody = JSON.stringify(payload);
const validSignature =
  "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(rawBody).digest("hex");
const badSignature =
  "sha256=" + crypto.createHmac("sha256", "wrong-secret").update(rawBody).digest("hex");

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "messenger-p10-"));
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

function parseLogs(text: string, strict = true): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith("{")) {
      if (strict) assert.fail(`non-JSON server log line: ${line}`);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      assert.fail(`non-JSON server log line: ${line}`);
    }
    if (parsed && typeof parsed === "object") {
      records.push(parsed as Record<string, unknown>);
    }
  }
  return records;
}

function requestIdOf(res: Response): string {
  const value = res.headers.get("x-request-id");
  assert.ok(value && value.trim() !== "", "gateway returns X-Request-Id");
  return value;
}

async function main(): Promise<void> {
  const admin = createRedisConnection(REDIS_URL);
  admin.on("error", () => {});
  await admin.flushdb();

  try {
    const res = await fetch(`${GATEWAY_URL}/health`);
    await res.text();
  } catch {
    throw new Error(
      `APISIX gateway is not reachable at ${GATEWAY_URL}; run: docker compose -f compose.apisix.yml up -d`,
    );
  }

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
    PAGE_ID: "PAGE_10",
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
          const res = await fetch(`${FAKE_OPENCODE_URL}/session`);
          await res.text();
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
          const res = await fetch(`${GATEWAY_URL}/health`);
          const body = (await res.json()) as { status?: unknown };
          return res.status === 200 && body.status === "ok";
        } catch {
          return false;
        }
      },
      "gateway /health",
    );

    await waitFor(
      async () => {
        try {
          const res = await fetch(`${GATEWAY_URL}/ready`);
          const body = (await res.json()) as { ready?: unknown };
          return res.status === 200 && body.ready === true;
        } catch {
          return false;
        }
      },
      "gateway /ready",
    );
    const readyRes = await fetch(`${GATEWAY_URL}/ready`);
    const readyBody = (await readyRes.json()) as {
      ready: boolean;
      checks: { db: string; redis: string; sender: string };
    };
    assert.deepEqual(readyBody, {
      ready: true,
      checks: { db: "ok", redis: "ok", sender: "bullmq" },
    });
    requestIdOf(readyRes);

    const challenge = `p10-challenge-${Date.now()}`;
    const verifyRes = await fetch(
      `${GATEWAY_URL}/webhook?hub.mode=subscribe` +
        `&hub.verify_token=${encodeURIComponent(VERIFY_TOKEN)}` +
        `&hub.challenge=${encodeURIComponent(challenge)}`,
    );
    const verifyText = await verifyRes.text();
    assert.equal(verifyRes.status, 200, "GET /webhook verify through gateway is 200");
    assert.equal(verifyText, challenge, "challenge passes through gateway");
    assert.ok(requestIdOf(verifyRes));

    const badVerifyRes = await fetch(
      `${GATEWAY_URL}/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=x`,
    );
    await badVerifyRes.text();
    assert.equal(badVerifyRes.status, 403, "wrong verify token through gateway is 403");
    assert.ok(requestIdOf(badVerifyRes));

    const postAt = Date.now();
    const postRes = await fetch(`${GATEWAY_URL}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": validSignature },
      body: rawBody,
    });
    const postRequestId = requestIdOf(postRes);
    const postText = await postRes.text();
    assert.equal(postRes.status, 200, "signed POST through gateway ACKs 200");
    assert.equal(postText, "EVENT_RECEIVED");

    await waitFor(
      async () => {
        try {
          const local = await fetch(`${LOCAL_URL}/health`);
          return local.status === 200;
        } catch {
          return false;
        }
      },
      "local server",
    );
    await waitFor(
      () => readOutbox(MID)?.status === "sent" && srv.getStdout().includes("outbox sent:"),
      "reply sent via gateway ingress",
    );
    assert.ok(Date.now() - postAt < 10_000, "signed POST full pipeline completes promptly");

    const sent = readOutbox(MID)!;
    const graphRequests = (await (
      await fetch(`${FAKE_GRAPH_URL}/__requests`)
    ).json()) as Array<{ recipient?: { id?: string }; message?: { text?: string } }>;
    assert.equal(graphRequests.length, 1, "Graph gets one reply");
    assert.equal(graphRequests[0].recipient?.id, SENDER_ID);
    assert.equal(graphRequests[0].message?.text, "fake reply");

    const records = parseLogs(srv.getStdout());
    const accepted = records.find(
      (record) => record.msg === "webhook accepted" && record.mid === MID,
    );
    assert.ok(accepted, "webhook accepted log exists");
    assert.equal(
      accepted.requestId,
      postRequestId,
      "gateway request id propagates to the app log",
    );
    const summary = records.find(
      (record) => record.msg === "webhook summary" && record.requestId === postRequestId,
    );
    assert.ok(summary, "webhook summary carries the same request id");
    assert.equal(summary.enqueued, 1);
    assert.equal(sent.status, "sent");
    assert.equal(sent.mid, MID);
    const processed = records.find(
      (record) => typeof record.msg === "string" && record.msg.startsWith(`worker processed: ${MID}`),
    );
    assert.equal(processed?.outboxId, sent.id, "worker processed log carries the outbox id");

    const trace = records.filter(
      (record) =>
        record.mid === MID ||
        (typeof record.msg === "string" && record.msg.includes(MID)),
    );
    for (const needle of ["webhook accepted", "worker processed:", "opencode reply:", "outbox sent:"]) {
      assert.ok(
        trace.some((record) => typeof record.msg === "string" && record.msg.includes(needle)),
        `trace includes ${needle}`,
      );
    }

    const replayRes = await fetch(`${GATEWAY_URL}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": validSignature },
      body: rawBody,
    });
    await replayRes.text();
    assert.equal(replayRes.status, 200, "replay through gateway ACKs 200");
    assert.ok(requestIdOf(replayRes));
    await sleep(300);
    assert.equal(
      ((await (await fetch(`${FAKE_GRAPH_URL}/__requests`)).json()) as unknown[]).length,
      1,
      "replay sends no second Graph request",
    );

    const badSigRes = await fetch(`${GATEWAY_URL}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": badSignature },
      body: rawBody,
    });
    const badSigRequestId = requestIdOf(badSigRes);
    await badSigRes.text();
    assert.equal(badSigRes.status, 403, "bad signature through gateway is 403");
    await waitFor(
      () =>
        parseLogs(srv.getStdout() + "\n" + srv.getStderr(), false).some(
          (record) =>
            record.msg === "webhook signature rejected" &&
            record.requestId === badSigRequestId,
        ),
      "rejected signature log carries request id",
    );

    const statuses: number[] = [];
    await Promise.all(
      Array.from({ length: 120 }, async () => {
        const res = await fetch(
          `${GATEWAY_URL}/webhook?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=x`,
        );
        await res.text();
        statuses.push(res.status);
      }),
    );
    const rateLimited = statuses.filter((status) => status === 429).length;
    const passed = statuses.filter((status) => status === 403).length;
    assert.ok(passed > 0, `expected some requests to pass the limiter, statuses=${statuses}`);
    assert.ok(
      rateLimited > 0,
      `expected limit-req to return 429, got ${rateLimited}/120; statuses=${statuses}`,
    );
    assert.equal(
      statuses.filter((status) => status !== 403 && status !== 429).length,
      0,
      "rate-limited gateway only returns 403 or 429",
    );

    killChild(srv.child, "SIGTERM");
    await waitForExit(srv.child, 5_000);
    assert.equal(srv.child.exitCode, 0, "graceful shutdown exits cleanly");

    console.log(
      `p10 check ok (requestId=${postRequestId}, rateLimited=${rateLimited}/120)`,
    );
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
