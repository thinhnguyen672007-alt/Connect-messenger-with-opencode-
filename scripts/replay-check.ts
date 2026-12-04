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

const payload = {
  object: "page",
  entry: [
    {
      id: "PAGE_1",
      time: Date.now(),
      messaging: [
        {
          sender: { id: "USER_1" },
          recipient: { id: "PAGE_1" },
          timestamp: Date.now(),
          message: { mid: "mid.replay.1", text: "hello" },
        },
      ],
    },
  ],
};

const rawBody = JSON.stringify(payload);
const validSignature =
  "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(rawBody).digest("hex");
const corruptSignature =
  "sha256=" + crypto.createHmac("sha256", "wrong-secret").update(rawBody).digest("hex");

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "messenger-replay-"));
const dbPath = path.join(dbDir, "data.db");

const child = spawn("npx", ["tsx", "src/server.ts"], {
  env: { ...process.env, VERIFY_TOKEN, APP_SECRET, DB_PATH: dbPath },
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function waitForHealth(timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${BASE_URL}/health`);
      await res.text();
      if (res.ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error(`server did not become healthy\nstderr:\n${stderr}`);
}

async function waitForOutput(pattern: RegExp, timeoutMs = 5_000, from = 0): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pattern.test(stdout.slice(from))) return;
    await sleep(50);
  }
  throw new Error(`timed out waiting for ${pattern}\nstdout:\n${stdout}\nstderr:\n${stderr}`);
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

function stopChild(): void {
  if (!child.pid || child.killed) return;
  try {
    if (process.platform === "win32") child.kill("SIGTERM");
    else process.kill(-child.pid, "SIGTERM");
  } catch {}
}

async function main(): Promise<void> {
  await waitForHealth();

  assert.equal(await post(corruptSignature), 403, "corrupted signature must be rejected");

  const firstOffset = stdout.length;
  assert.equal(await post(validSignature), 200, "first valid POST must ACK");
  await waitForOutput(/webhook summary:.*enqueued: 1/, 5_000, firstOffset);
  await waitForOutput(/worker processed: mid\.replay\.1/, 5_000, firstOffset);

  const replayOffset = stdout.length;
  assert.equal(await post(validSignature), 200, "duplicate POST must still ACK");
  await waitForOutput(/webhook summary:.*skipped: 1/, 5_000, replayOffset);

  const processed = stdout.match(/worker processed: mid\.replay\.1/g)?.length ?? 0;
  assert.equal(processed, 1, `expected one worker processed log, saw ${processed}`);
}

main()
  .then(() => {
    stopChild();
    console.log("replay check ok");
    process.exit(0);
  })
  .catch((err) => {
    stopChild();
    console.error(err);
    process.exit(1);
  });
