import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const HOST = "127.0.0.1";
const PORT = 3000;
const BASE_URL = `http://${HOST}:${PORT}`;
const FAKE_PORT = Number(process.env.FAKE_OPENCODE_PORT ?? 4097);
const FAKE_URL = `http://${HOST}:${FAKE_PORT}`;
const VERIFY_TOKEN = "test-verify";
const APP_SECRET = "test-secret";
const SENDER_ID = "USER_1";
const MID = "mid.opencode.1";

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
          message: { mid: MID, text: "/code hello opencode" },
        },
      ],
    },
  ],
};

const rawBody = JSON.stringify(payload);
const validSignature =
  "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(rawBody).digest("hex");

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "messenger-opencode-"));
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
  return {
    child,
    getStdout: () => stdout,
    getStderr: () => stderr,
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
  if (child.exitCode !== null) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("timed out waiting for child exit")), timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

async function shutdown(child: ReturnType<typeof spawn>): Promise<void> {
  if (child.exitCode !== null) return;
  killChild(child, "SIGTERM");
  try {
    await waitForExit(child);
  } catch {
    killChild(child, "SIGKILL");
    await waitForExit(child).catch(() => {});
  }
}

async function waitForFake(getStderr: () => string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${FAKE_URL}/session`);
      await res.text();
      return;
    } catch {}
    await sleep(100);
  }
  throw new Error(`fake opencode did not become reachable\nstderr:\n${getStderr()}`);
}

async function waitForHealth(getStderr: () => string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      await res.text();
      if (res.ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error(`server did not become healthy\nstderr:\n${getStderr()}`);
}

type OutboxRow = {
  mid: string;
  recipient_id: string;
  reply_text: string;
  status: string;
};

function readState(): { outbox: OutboxRow[]; processedAt: number | null } {
  if (!fs.existsSync(dbPath)) return { outbox: [], processedAt: null };
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const outbox = db
      .prepare("SELECT mid, recipient_id, reply_text, status FROM outbox")
      .all() as OutboxRow[];
    const message = db
      .prepare("SELECT processed_at FROM messages WHERE mid = ?")
      .get(MID) as { processed_at: number | null } | undefined;
    return { outbox, processedAt: message?.processed_at ?? null };
  } finally {
    db.close();
  }
}

async function waitForOutbox(
  getStdout: () => string,
  getStderr: () => string,
  timeoutMs = 10_000,
): Promise<OutboxRow> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const { outbox } = readState();
      if (outbox.length > 0) return outbox[0];
    } catch {}
    await sleep(50);
  }
  throw new Error(
    `timed out waiting for outbox row\nstdout:\n${getStdout()}\nstderr:\n${getStderr()}`,
  );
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
  const fake = spawnTracked("npx", ["tsx", "scripts/fake-opencode.ts"], {
    ...process.env,
    FAKE_OPENCODE_PORT: String(FAKE_PORT),
  });
  const srv = spawnTracked("npx", ["tsx", "src/server.ts"], {
    ...process.env,
    VERIFY_TOKEN,
    APP_SECRET,
    DB_PATH: dbPath,
    PAGE_ID: "PAGE_1",
    OWNER_PSID: SENDER_ID,
    OPENCODE_SERVER_PASSWORD: "fake-only",
    OPENCODE_URL: FAKE_URL,
  });

  try {
    await waitForFake(fake.getStderr);
    await waitForHealth(srv.getStderr);

    assert.equal(await post(validSignature), 200, "POST must ACK");

    const row = await waitForOutbox(srv.getStdout, srv.getStderr);
    const state = readState();
    assert.equal(state.outbox.length, 1, "exactly one outbox row");
    assert.equal(row.mid, MID, "outbox row names the message");
    assert.equal(row.recipient_id, SENDER_ID, "outbox recipient matches sender");
    assert.equal(row.reply_text, "fake reply", "outbox holds fake reply text");
    assert.equal(row.status, "pending", "outbox row is pending");
    assert.notEqual(state.processedAt, null, "message is marked processed");

    assert.equal(await post(validSignature), 200, "replay POST must ACK");
    await sleep(300);
    assert.equal(readState().outbox.length, 1, "replay does not add an outbox row");
  } finally {
    await shutdown(srv.child);
    await shutdown(fake.child);
  }
}

main()
  .then(() => {
    console.log("opencode check ok");
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
