import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const HOST = "127.0.0.1";
const PORT = 15400;
const BASE_URL = `http://${HOST}:${PORT}`;
const FAKE_OPENCODE_PORT = 15401;
const FAKE_OPENCODE_URL = `http://${HOST}:${FAKE_OPENCODE_PORT}`;
const FAKE_GRAPH_PORT = 15402;
const FAKE_GRAPH_URL = `http://${HOST}:${FAKE_GRAPH_PORT}`;
const VERIFY_TOKEN = "test-verify";
const APP_SECRET = "test-secret";
const PAGE_ACCESS_TOKEN = "test-token";
const SENDER_ID = "USER_1";
const MID = "mid.send.1";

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
          message: { mid: MID, text: "/code hello send" },
        },
      ],
    },
  ],
};

const rawBody = JSON.stringify(payload);
const validSignature =
  "sha256=" + crypto.createHmac("sha256", APP_SECRET).update(rawBody).digest("hex");

const dbDir = fs.mkdtempSync(path.join(os.tmpdir(), "messenger-send-"));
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

async function waitForFakeOpenCode(getStderr: () => string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${FAKE_OPENCODE_URL}/session`);
      await res.text();
      return;
    } catch {}
    await sleep(100);
  }
  throw new Error(`fake opencode did not become reachable\nstderr:\n${getStderr()}`);
}

async function waitForFakeGraph(getStderr: () => string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${FAKE_GRAPH_URL}/__requests`);
      await res.text();
      if (res.ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error(`fake graph did not become reachable\nstderr:\n${getStderr()}`);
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
  sent_at: number | null;
};

function readState(): { outbox: OutboxRow[]; senderId: string | null } {
  if (!fs.existsSync(dbPath)) return { outbox: [], senderId: null };
  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const outbox = db
      .prepare(
        "SELECT mid, recipient_id, reply_text, status, sent_at FROM outbox ORDER BY id ASC",
      )
      .all() as OutboxRow[];
    const message = db.prepare("SELECT sender_id FROM messages WHERE mid = ?").get(MID) as
      | { sender_id: string }
      | undefined;
    return { outbox, senderId: message?.sender_id ?? null };
  } finally {
    db.close();
  }
}

async function waitForSent(
  getStdout: () => string,
  getStderr: () => string,
  timeoutMs = 10_000,
): Promise<OutboxRow> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const row = readState().outbox[0];
      if (row?.status === "sent") return row;
      if (row?.status === "failed") {
        throw new Error(`outbox row failed: ${JSON.stringify(row)}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("outbox row failed")) throw err;
    }
    await sleep(50);
  }
  throw new Error(
    `timed out waiting for sent outbox row\nstdout:\n${getStdout()}\nstderr:\n${getStderr()}`,
  );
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

async function post(signature: string, body = rawBody): Promise<number> {
  const res = await fetch(`${BASE_URL}/webhook`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-hub-signature-256": signature,
    },
    body,
  });
  await res.text();
  return res.status;
}

async function main(): Promise<void> {
  const fakeOpenCode = spawnTracked("npx", ["tsx", "scripts/fake-opencode.ts"], {
    ...process.env,
    FAKE_HOST: HOST, FAKE_OPENCODE_PORT: String(FAKE_OPENCODE_PORT),
  });
  const fakeGraph = spawnTracked("npx", ["tsx", "scripts/fake-graph.ts"], {
    ...process.env,
    FAKE_HOST: HOST, FAKE_GRAPH_PORT: String(FAKE_GRAPH_PORT),
  });
  const startBot = (owner: string) => spawnTracked("npx", ["tsx", "src/server.ts"], {
    ...process.env,
    HOST, PORT: String(PORT), REDIS_URL: "", PAIRING_CODE: "only-for-test",
    VERIFY_TOKEN,
    APP_SECRET,
    DB_PATH: dbPath,
    PAGE_ID: "PAGE_1",
    OWNER_PSID: owner,
    OPENCODE_SERVER_PASSWORD: "fake-only",
    OPENCODE_URL: FAKE_OPENCODE_URL,
    PAGE_ACCESS_TOKEN,
    FB_GRAPH_URL: FAKE_GRAPH_URL,
    OUTBOX_POLL_MS: "100",
  });

  let srv = startBot("");
  const signed = (body: string) =>
    post("sha256=" + crypto.createHmac("sha256", APP_SECRET).update(body).digest("hex"), body);
  try {
    await waitForFakeOpenCode(fakeOpenCode.getStderr);
    await waitForFakeGraph(fakeGraph.getStderr);
    await waitForHealth(srv.getStderr);
    const pair = rawBody.replace("/code hello send", "/pair only-for-test");
    assert.equal(await post(validSignature), 200);
    assert.equal(await signed(pair), 200);
    await sleep(100);
    assert.match(srv.getStdout(), /pairing candidate/);
    assert.ok(!srv.getStdout().includes("only-for-test"));
    assert.equal(readState().senderId, null);
    await shutdown(srv.child);
    srv = startBot(SENDER_ID);
    await waitForHealth(srv.getStderr);
    assert.equal(await post(validSignature + "xx"), 403);
    assert.equal(await post("bad", "x".repeat(1024 * 1024 + 1)), 413);
    assert.equal(await signed(rawBody.replace(SENDER_ID, "OTHER")), 200);
    assert.equal(await signed(rawBody.replaceAll("PAGE_1", "OTHER")), 200);
    assert.equal(await signed(rawBody.replace("/code ", "")), 200);
    assert.equal(readState().senderId, null, "ignored messages never reach SQLite");
    assert.match(srv.getStdout(), /redis: not configured, poll sender active/);
    assert.match(srv.getStdout(), /messenger sender enabled/);

    assert.equal(await post(validSignature), 200, "POST must ACK");

    const sent = await waitForSent(srv.getStdout, srv.getStderr);
    const state = readState();
    assert.equal(state.outbox.length, 1, "exactly one outbox row");
    assert.equal(sent.status, "sent", "outbox row is sent");
    assert.notEqual(sent.sent_at, null, "sent_at is set");
    assert.equal(sent.recipient_id, state.senderId, "outbox recipient matches sender");

    const requests = await getGraphRequests();
    assert.equal(requests.length, 1, "exactly one Graph request");
    assert.equal(requests[0].recipient?.id, SENDER_ID, "Graph recipient matches sender");
    assert.equal(requests[0].messaging_type, "RESPONSE", "Graph messaging_type is RESPONSE");
    assert.equal(requests[0].message?.text, "fake reply", "Graph text is the reply");
    assert.match(srv.getStdout(), /outbox sent:/, "server logs the send");

    assert.equal(await post(validSignature), 200, "replay POST must ACK");
    await sleep(300);
    assert.equal((await getGraphRequests()).length, 1, "replay sends no Graph request");
    assert.equal(readState().outbox.length, 1, "replay adds no outbox row");
  } finally {
    await shutdown(srv.child);
    await shutdown(fakeGraph.child);
    await shutdown(fakeOpenCode.child);
  }
}

main()
  .then(() => {
    console.log("send check ok");
    process.exit(0);
  })
  .catch((err) => {
    console.error(err);
    process.exit(1);
  });
