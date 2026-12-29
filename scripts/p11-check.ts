import assert from "node:assert/strict";
import crypto from "node:crypto";
import { spawn, spawnSync } from "node:child_process";

const HOST = "127.0.0.1";
const APP_PORT = process.env.P11_APP_PORT ?? "3310";
const APP_URL = `http://${HOST}:${APP_PORT}`;
const FAKE_OPENCODE_PORT = 4597;
const FAKE_GRAPH_PORT = 4598;
const PROJECT = "messenger-p11-check";

const VERIFY_TOKEN = "p11-verify-token";
const APP_SECRET = "p11-app-secret";
const PAGE_ACCESS_TOKEN = "p11-page-token";
const SENDER_ID = "USER_11";
const MID = "mid.p11.1";

const payload = {
  object: "page",
  entry: [
    {
      id: "PAGE_11",
      time: Date.now(),
      messaging: [
        {
          sender: { id: SENDER_ID },
          recipient: { id: "PAGE_11" },
          timestamp: Date.now(),
          message: { mid: MID, text: "/code hello docker" },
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

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

const COMPOSE_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  VERIFY_TOKEN,
  APP_SECRET,
  PAGE_ACCESS_TOKEN,
  PAGE_ID: "PAGE_11",
  OWNER_PSID: SENDER_ID,
  OPENCODE_SERVER_PASSWORD: "fake-only",
  OPENCODE_URL: `http://host.docker.internal:${FAKE_OPENCODE_PORT}`,
  FB_GRAPH_URL: `http://host.docker.internal:${FAKE_GRAPH_PORT}`,
  OUTBOX_POLL_MS: "50",
  RECONCILE_MS: "150",
  SEND_BACKOFF_MS: "150",
  SEND_THROTTLE_MS: "1000",
  LOG_LEVEL: "info",
  APP_PORT,
};

type RunResult = { status: number | null; stdout: string; stderr: string };

function run(command: string, args: string[], timeout = 60_000): RunResult {
  const result = spawnSync(command, args, {
    cwd: process.cwd(),
    env: COMPOSE_ENV,
    encoding: "utf8",
    timeout,
  });
  if (result.error) throw result.error;
  return { status: result.status, stdout: result.stdout, stderr: result.stderr };
}

function compose(args: string[], allowFailure = false, timeout = 240_000): RunResult {
  const result = run("docker", ["compose", "-f", "compose.yml", "-p", PROJECT, ...args], timeout);
  if (!allowFailure && result.status !== 0) {
    throw new Error(
      `docker compose ${args.join(" ")} failed (${result.status})\nstdout:\n${result.stdout}\nstderr:\n${result.stderr}`,
    );
  }
  return result;
}

type ChildInfo = {
  child: ReturnType<typeof spawn>;
  getStderr: () => string;
};

function spawnTracked(command: string, args: string[], env: NodeJS.ProcessEnv): ChildInfo {
  const child = spawn(command, args, {
    cwd: process.cwd(),
    env,
    stdio: ["ignore", "pipe", "pipe"],
    detached: process.platform !== "win32",
  });
  let stderr = "";
  child.stderr?.on("data", (chunk: Buffer) => {
    stderr += chunk.toString("utf8");
  });
  return { child, getStderr: () => stderr };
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

async function stopChild(info: ChildInfo): Promise<void> {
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
  timeoutMs = 20_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await check()) return;
    await sleep(100);
  }
  throw new Error(`timed out waiting for ${label}`);
}

function parseLogs(text: string): Array<Record<string, unknown>> {
  const records: Array<Record<string, unknown>> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed && typeof parsed === "object") {
        records.push(parsed as Record<string, unknown>);
      }
    } catch {
      assert.fail(`non-JSON server log line: ${line}`);
    }
  }
  return records;
}

async function main(): Promise<void> {
  const fakeOpenCode = spawnTracked("npx", ["tsx", "scripts/fake-opencode.ts"], {
    ...process.env,
    FAKE_OPENCODE_PORT: String(FAKE_OPENCODE_PORT),
    FAKE_HOST: "0.0.0.0",
  });
  const fakeGraph = spawnTracked("npx", ["tsx", "scripts/fake-graph.ts"], {
    ...process.env,
    FAKE_GRAPH_PORT: String(FAKE_GRAPH_PORT),
    FAKE_HOST: "0.0.0.0",
  });

  let containerId = "";
  try {
    await waitFor(
      async () => {
        try {
          const res = await fetch(`http://${HOST}:${FAKE_OPENCODE_PORT}/session`);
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
          const res = await fetch(`http://${HOST}:${FAKE_GRAPH_PORT}/__requests`);
          await res.text();
          return res.ok;
        } catch {
          return false;
        }
      },
      "fake graph",
    );

    compose(["down", "-v", "--remove-orphans"], true, 60_000);
    compose(["up", "-d", "--build"]);

    await waitFor(
      async () => {
        try {
          const res = await fetch(`${APP_URL}/health`);
          const body = (await res.json()) as { status?: unknown };
          return res.status === 200 && body.status === "ok";
        } catch {
          return false;
        }
      },
      "container /health",
      30_000,
    );
    await waitFor(
      async () => {
        try {
          const res = await fetch(`${APP_URL}/ready`);
          const body = (await res.json()) as { ready?: unknown };
          return res.status === 200 && body.ready === true;
        } catch {
          return false;
        }
      },
      "container /ready",
      30_000,
    );
    const readyRes = await fetch(`${APP_URL}/ready`);
    assert.deepEqual(await readyRes.json(), {
      ready: true,
      checks: { db: "ok", redis: "ok", sender: "bullmq" },
    });

    const ps = compose(["ps", "-q", "app"]);
    containerId = ps.stdout.trim().split("\n")[0] ?? "";
    assert.ok(containerId, "app container id found");

    const postRes = await fetch(`${APP_URL}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": validSignature },
      body: rawBody,
    });
    const postText = await postRes.text();
    assert.equal(postRes.status, 200, "signed POST to container ACKs 200");
    assert.equal(postText, "EVENT_RECEIVED");

    await waitFor(
      async () => {
        try {
          const res = await fetch(`http://${HOST}:${FAKE_GRAPH_PORT}/__requests`);
          const requests = (await res.json()) as unknown[];
          return requests.length === 1;
        } catch {
          return false;
        }
      },
      "container reply reaches fake Graph",
      15_000,
    );
    const graphRequests = (await (
      await fetch(`http://${HOST}:${FAKE_GRAPH_PORT}/__requests`)
    ).json()) as Array<{ recipient?: { id?: string }; message?: { text?: string } }>;
    assert.equal(graphRequests[0].recipient?.id, SENDER_ID);
    assert.equal(graphRequests[0].message?.text, "fake reply");

    let records: Array<Record<string, unknown>> = [];
    await waitFor(
      () => {
        const logs = run("docker", ["logs", containerId]);
        records = parseLogs(logs.stdout + "\n" + logs.stderr);
        return records.some(
          (record) => typeof record.msg === "string" && record.msg.startsWith("outbox sent:"),
        );
      },
      "container outbox sent log",
      10_000,
    );
    const trace = records.filter(
      (record) =>
        record.mid === MID ||
        (typeof record.msg === "string" && record.msg.includes(MID)),
    );
    for (const needle of ["webhook accepted", "worker processed:", "opencode reply:", "outbox sent:"]) {
      assert.ok(
        trace.some((record) => typeof record.msg === "string" && record.msg.includes(needle)),
        `container trace includes ${needle}`,
      );
    }
    const sentLog = trace.find(
      (record) => typeof record.msg === "string" && record.msg.startsWith("outbox sent:"),
    );
    assert.equal(typeof sentLog?.outboxId, "number", "outbox sent carries outboxId");
    assert.equal(sentLog?.mid, MID);

    const user = run("docker", ["inspect", "--format", "{{.Config.User}}", containerId]);
    assert.equal(user.stdout.trim(), "node", "container runs as non-root node user");
    const uid = run("docker", ["exec", containerId, "node", "-e", "console.log(process.getuid())"]);
    assert.equal(uid.status, 0, uid.stderr);
    assert.notEqual(uid.stdout.trim(), "0", "runtime process uid is not root");

    await waitFor(
      () => {
        const health = run("docker", ["inspect", "--format", "{{.State.Health.Status}}", containerId]);
        return health.stdout.trim() === "healthy";
      },
      "container healthcheck healthy",
      30_000,
    );

    const replayRes = await fetch(`${APP_URL}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": validSignature },
      body: rawBody,
    });
    await replayRes.text();
    assert.equal(replayRes.status, 200, "container replay ACKs 200");
    await sleep(300);
    assert.equal(
      ((await (
        await fetch(`http://${HOST}:${FAKE_GRAPH_PORT}/__requests`)
      ).json()) as unknown[]).length,
      1,
      "container replay sends no second Graph request",
    );

    const badSigRes = await fetch(`${APP_URL}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-hub-signature-256": badSignature },
      body: rawBody,
    });
    await badSigRes.text();
    assert.equal(badSigRes.status, 403, "bad signature to container is 403");

    const stopRes = run("docker", ["stop", "-t", "5", containerId], 30_000);
    assert.equal(stopRes.status, 0, stopRes.stderr);
    const exitCode = run("docker", ["inspect", "--format", "{{.State.ExitCode}}", containerId]);
    assert.equal(exitCode.stdout.trim(), "0", "container exits cleanly on SIGTERM");

    console.log("p11 check ok");
  } finally {
    compose(["down", "-v", "--remove-orphans"], true, 90_000);
    await stopChild(fakeGraph);
    await stopChild(fakeOpenCode);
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
