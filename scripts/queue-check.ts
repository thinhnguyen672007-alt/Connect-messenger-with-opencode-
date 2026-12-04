import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const HOST = "127.0.0.1";
const PORT = 3000;
const BASE_URL = `http://${HOST}:${PORT}`;
const VERIFY_TOKEN = "test-verify";
const APP_SECRET = "test-secret";
const WORKER_DELAY_MS = 500;

const mids = [0, 1, 2, 3, 4].map((i) => `mid.queue.${i}`);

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
        message: { mid, text: `hello ${i}` },
      })),
    },
  ],
};

const rawBody = JSON.stringify(payload);
const validSignature =
  "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(rawBody).digest("hex");

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "messenger-queue-"));
const dbPath = path.join(dbDir, "data.db");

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
let exitInfo: string | null = null;
child.stdout?.on("data", (chunk: Buffer) => {
  stdout += chunk.toString("utf8");
});
child.stderr?.on("data", (chunk: Buffer) => {
  stderr += chunk.toString("utf8");
});
child.on("exit", (code, signal) => {
  exitInfo = `code=${code} signal=${signal}`;
});

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function ensureChildAlive(): void {
  if (exitInfo) throw new Error(`server exited early (${exitInfo})\nstdout:\n${stdout}\nstderr:\n${stderr}`);
}

async function waitForHealth(timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    ensureChildAlive();
    try {
      const res = await fetch(`${BASE_URL}/health`);
      await res.text();
      if (res.ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error(`server did not become healthy\nstdout:\n${stdout}\nstderr:\n${stderr}`);
}

async function waitForProcessed(timeoutMs = 15_000, from = 0): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    ensureChildAlive();
    const text = stdout.slice(from);
    if (mids.every((mid) => text.includes(`worker processed: ${mid}`))) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for worker output\nstdout:\n${stdout}\nstderr:\n${stderr}`);
}

async function timedPost(signature: string): Promise<{ status: number; elapsed: number }> {
  const started = Date.now();
  const res = await fetch(`${BASE_URL}/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": signature,
    },
    body: rawBody,
  });
  await res.text();
  return { status: res.status, elapsed: Date.now() - started };
}

function stopChild(): void {
  if (!child.pid || child.killed) return;
  try {
    if (process.platform === "win32") child.kill("SIGTERM");
    else process.kill(-child.pid, "SIGTERM");
  } catch {}
}

async function main(): Promise<void> {
  await waitForHealth();

  const firstOffset = stdout.length;
  const first = await timedPost(validSignature);
  assert.equal(first.status, 200, "first POST must ACK");
  assert.ok(first.elapsed < 300, `first POST took ${first.elapsed}ms, expected < 300ms`);

  await waitForProcessed(15_000, firstOffset);
  const processedLines = Array.from(
    stdout.slice(firstOffset).matchAll(/worker processed: (mid\.queue\.\d+)/g),
  ).map((match) => match[1]);
  assert.deepEqual(processedLines, mids, "worker must process messages in enqueue order");

  const replayOffset = stdout.length;
  const replay = await timedPost(validSignature);
  assert.equal(replay.status, 200, "duplicate POST must still ACK");
  assert.ok(replay.elapsed < 300, `replay POST took ${replay.elapsed}ms, expected < 300ms`);

  await sleep(WORKER_DELAY_MS + 200);
  const newLines = stdout.slice(replayOffset).match(/worker processed:/g)?.length ?? 0;
  assert.equal(newLines, 0, `expected zero new worker lines on replay, saw ${newLines}`);
}

main()
  .then(() => {
    stopChild();
    console.log("queue check ok");
    process.exit(0);
  })
  .catch((err) => {
    stopChild();
    console.error(err);
    process.exit(1);
  });
