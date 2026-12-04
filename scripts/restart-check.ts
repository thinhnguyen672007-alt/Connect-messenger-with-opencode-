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
const VERIFY_TOKEN = "test-verify";
const APP_SECRET = "test-secret";
const WORKER_DELAY_MS = 500;

const mids = ["mid.restart.1", "mid.restart.2"];
const texts = ["hello 1", "hello 2"];

const payload = {
  object: "page",
  entry: [
    {
      id: "PAGE_1",
      time: Date.now(),
      messaging: mids.map((mid, i) => ({
        sender: { id: "USER_1" },
        recipient: { id: "PAGE_1" },
        timestamp: Date.now() + i,
        message: { mid, text: texts[i] },
      })),
    },
  ],
};

const rawBody = JSON.stringify(payload);
const validSignature =
  "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(rawBody).digest("hex");

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "messenger-restart-"));
const dbPath = path.join(dbDir, "data.db");

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function spawnServer() {
  const child = spawn("npx", ["tsx", "src/server.ts"], {
    env: {
      ...process.env,
      VERIFY_TOKEN,
      APP_SECRET,
      WORKER_DELAY_MS: String(WORKER_DELAY_MS),
      DB_PATH: dbPath,
    },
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

async function waitForOutput(
  getStdout: () => string,
  getStderr: () => string,
  pattern: RegExp,
  timeoutMs = 10_000,
  from = 0,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pattern.test(getStdout().slice(from))) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${pattern}\nstdout:\n${getStdout()}\nstderr:\n${getStderr()}`);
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
  let srv = spawnServer();
  try {
    await waitForHealth(srv.getStderr);
    assert.equal(await post(validSignature), 200, "first POST must ACK");
    await waitForOutput(srv.getStdout, srv.getStderr, /worker processed: mid\.restart\.1/, 10_000, 0);

    killChild(srv.child, "SIGKILL");
    await waitForExit(srv.child);

    srv = spawnServer();
    await waitForHealth(srv.getStderr);
    await waitForOutput(srv.getStdout, srv.getStderr, /accepted but unprocessed: (\d+)/, 10_000, 0);
    const unprocessedMatch = srv.getStdout().match(/accepted but unprocessed: (\d+)/);
    assert.ok(unprocessedMatch, "startup log must include accepted but unprocessed");
    assert.ok(Number(unprocessedMatch[1]) >= 1, `expected unprocessed >= 1, got ${unprocessedMatch[1]}`);

    const replayOffset = srv.getStdout().length;
    assert.equal(await post(validSignature), 200, "replay POST must ACK");
    await waitForOutput(srv.getStdout, srv.getStderr, /webhook summary:.*skipped: 2/, 10_000, replayOffset);

    await sleep(WORKER_DELAY_MS + 300);
    const newProcessed = srv.getStdout().slice(replayOffset).match(/worker processed:/g)?.length ?? 0;
    assert.equal(newProcessed, 0, `expected zero new worker processed lines, saw ${newProcessed}`);

    const db = new DatabaseSync(dbPath);
    try {
      const rows = db
        .prepare("SELECT mid, text FROM messages ORDER BY mid ASC")
        .all() as Array<{ mid: string; text: string }>;
      assert.deepEqual(
        rows.map((r) => ({ mid: r.mid, text: r.text })),
        [
          { mid: "mid.restart.1", text: "hello 1" },
          { mid: "mid.restart.2", text: "hello 2" },
        ],
      );
    } finally {
      db.close();
    }

    killChild(srv.child, "SIGTERM");
    await waitForExit(srv.child).catch(() => killChild(srv.child, "SIGKILL"));
  } catch (err) {
    killChild(srv.child, "SIGKILL");
    await waitForExit(srv.child).catch(() => {});
    throw err;
  }
}

main()
  .then(() => {
    console.log("restart check ok");
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
