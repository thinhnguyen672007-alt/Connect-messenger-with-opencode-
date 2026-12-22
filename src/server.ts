import http from "node:http";
import crypto from "node:crypto";
import { extractMessages } from "./meta/parser.js";
import { openDb } from "./db.js";
import { SqliteStore } from "./store.js";
import { MessageQueue } from "./queue.js";
import { Worker } from "./worker.js";
import { OpenCodeClient } from "./opencode.js";
import { MessengerClient } from "./messenger.js";
import { OutboxSender } from "./sender.js";
import { loadQueueConfig } from "./config.js";
import { createRedisConnection, probeRedis } from "./redis.js";
import { SendQueue } from "./send-queue.js";
import { OutboxDelivery, SendWorker } from "./send-worker.js";
import { Reconciler } from "./reconciler.js";

const HOST = "127.0.0.1";
const PORT = 3000;
const MAX_BODY_BYTES = 1024 * 1024;
const QUEUE_CAP = 1000;
const WORKER_DELAY_MS = Number(process.env.WORKER_DELAY_MS ?? 0);

const VERIFY_TOKEN = process.env.VERIFY_TOKEN;
const APP_SECRET = process.env.APP_SECRET;

if (!VERIFY_TOKEN) {
  console.warn("warning: VERIFY_TOKEN is not set, webhook verification will fail");
  process.exit(1);
}

if(!APP_SECRET) {
  console.warn("warning: APP_SECRET is not set, verification fail");
  process.exit(1);
}

if(!Number.isInteger(PORT) || PORT < 1 || PORT > 65535) {
  console.warn("warning: PORT must be in range from 1 to 65535");
  process.exit(1);
}

function readQueueConfig(): ReturnType<typeof loadQueueConfig> {
  try {
    return loadQueueConfig(process.env);
  } catch (err) {
    console.warn(`warning: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const queueConfig = readQueueConfig();

const OPENCODE_URL = process.env.OPENCODE_URL;
const client = OPENCODE_URL
  ? new OpenCodeClient(OPENCODE_URL, {
      timeoutMs: Number(process.env.OPENCODE_TIMEOUT_MS ?? 60000),
    })
  : undefined;

const db = openDb(process.env.DB_PATH ?? "./data.db");
const store = new SqliteStore(db);
const queue = new MessageQueue();
const worker = new Worker(queue, { delayMs: WORKER_DELAY_MS, store, client });
worker.start();
console.log("accepted but unprocessed:", store.countUnprocessed());

if (OPENCODE_URL) {
  void (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      await fetch(`${OPENCODE_URL}/session`, { signal: controller.signal });
      console.log("opencode reachable: yes");
    } catch {
      console.log("opencode reachable: no");
    } finally {
      clearTimeout(timer);
    }
  })();
} else {
  console.log("opencode: not configured, worker in stub mode.");
}

const PAGE_ACCESS_TOKEN = process.env.PAGE_ACCESS_TOKEN;
let stopMessaging: (() => Promise<void>) | undefined;

if (!PAGE_ACCESS_TOKEN) {
  console.log("messenger: not configured, outbox sender disabled");
} else {
  const messenger = new MessengerClient(
    process.env.FB_GRAPH_URL ?? "https://graph.facebook.com/v21.0",
    PAGE_ACCESS_TOKEN,
    { timeoutMs: Number(process.env.FB_TIMEOUT_MS ?? 15000) },
  );

  if (!queueConfig.redisUrl) {
    console.log("redis: not configured, poll sender active");
    const sender = new OutboxSender(store, messenger, {
      pollMs: Number(process.env.OUTBOX_POLL_MS ?? 1000),
      maxAttempts: queueConfig.maxAttempts,
      pageAccessToken: PAGE_ACCESS_TOKEN,
      appSecret: APP_SECRET,
    });
    console.log("messenger sender enabled, pending outbox: " + store.countPendingOutbox());
    sender.start();
    stopMessaging = () => sender.stop();
  } else {
    const redisUrl = queueConfig.redisUrl;
    const redis = createRedisConnection(redisUrl);
    redis.on("error", (err: Error) => {
      console.log(`redis error: ${err.message}`);
    });
    void probeRedis(redisUrl).then((result) => console.log(`redis reachable: ${result}`));

    const sendQueue = new SendQueue({
      connection: redis,
      maxAttempts: queueConfig.maxAttempts,
      backoffMs: queueConfig.backoffMs,
    });
    const delivery = new OutboxDelivery(store, messenger, {
      maxAttempts: queueConfig.maxAttempts,
      pageAccessToken: PAGE_ACCESS_TOKEN,
      appSecret: APP_SECRET,
    });
    const sendWorker = new SendWorker(delivery, sendQueue, {
      throttleMs: queueConfig.throttleMs,
    });
    sendWorker.start(redis);
    const reconciler = new Reconciler(store, sendQueue, {
      intervalMs: queueConfig.reconcileMs,
    });
    console.log("messenger sender: bullmq");
    void sendQueue.resume().catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      console.log(`queue resume failed: ${message}`);
    });
    reconciler.start();

    stopMessaging = async () => {
      reconciler.stop();
      const cleanup = async () => {
        await sendWorker.stop();
        await sendQueue.close();
        await redis.quit();
      };
      await Promise.race([
        cleanup().catch(() => {}),
        new Promise<void>((resolve) => setTimeout(resolve, 1500)),
      ]);
      redis.disconnect();
    };
  }
}

if (stopMessaging) {
  const stop = () => {
    void stopMessaging!()
      .catch((err) => {
        console.log(
          `messenger shutdown error: ${err instanceof Error ? err.message : String(err)}`,
        );
      })
      .finally(() => {
        process.exit(0);
      });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

// chung một function sendjson
function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, {"Content-Type" : "application/json; charset=utf-8"});
  res.end(JSON.stringify(body));
  }

function readRawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;

    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if(size > maxBytes) {
        reject(new Error("BODY TOO LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  })
}

// Verify chữ ký meta 
function verifySignature(rawBody: Buffer, header: string | undefined, secret: string): boolean {
  if(!header?.startsWith("sha256=")) {
    return false;
  }

  const received = Buffer.from(header.slice("sha256=".length), "hex"); // chữ ký nhận từ meta gửi về 
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();// chữ ký kỳ vọng tạo ra trwuocs 

  if(received.length != expected.length) {
    return false;
  }

  return crypto.timingSafeEqual(received, expected); // so sánh giá trị 
}

// PHẦN 5: handler async + try/catch để await readRawBody và bắt lỗi chung
const server = http.createServer(async (req, res) => {
  try {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = url.pathname;

    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, { status: "ok" });
      return;
    }

    if (method === "GET" && pathname === "/webhook") {
      const mode = url.searchParams.get("hub.mode");
      const token = url.searchParams.get("hub.verify_token");
      const challenge = url.searchParams.get("hub.challenge");

      if (mode === "subscribe" && token === VERIFY_TOKEN && challenge !== null) {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(challenge);
        return;
      }

      sendJson(res, 403, { error: "Forbidden" });
      return;
    }

    // PHẦN 6: POST /webhook - đọc raw body, verify chữ ký, parse JSON, ACK 200
    if (method === "POST" && pathname === "/webhook") {
      const rawBody = await readRawBody(req, MAX_BODY_BYTES);
      const sigHeader = req.headers["x-hub-signature-256"];
      const signature = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;

      if (!verifySignature(rawBody, signature, APP_SECRET)) {
        sendJson(res, 403, { error: "Forbidden" });
        return;
      }

      let payload: unknown;
      try {
        payload = JSON.parse(rawBody.toString("utf8"));
      } catch {
        sendJson(res, 400, { error: "Invalid JSON" });
        return;
      }

      const messages = extractMessages(payload);
      let enqueued = 0;
      let skipped = 0;
      let dropped = 0;
      let storageFailed = false;

      for (const message of messages) {
        if (storageFailed) {
          break;
        }

        if (queue.size >= QUEUE_CAP) {
          dropped++;
          console.log("queue full, not marked:", message.mid);
          continue;
        }

        let fresh: boolean;
        try {
          fresh = store.accept(message);
        } catch {
          storageFailed = true;
          break;
        }

        if (!fresh) {
          skipped++;
          continue;
        }

        queue.enqueue({ ...message, receivedAt: Date.now() });
        enqueued++;
        worker.kick();
      }

      console.log("webhook summary:", {
        received: messages.length,
        enqueued,
        skipped,
        dropped,
        queueSize: queue.size,
      });

      if (dropped > 0 || storageFailed) {
        res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8" });
        res.end("SERVICE_UNAVAILABLE");
        return;
      }

      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("EVENT_RECEIVED");
      return;
    }

    sendJson(res, 404, { error: "Not Found" });
  } catch (err) {
    if (err instanceof Error && err.message === "BODY TOO LARGE") {
      sendJson(res, 413, { error: "Payload Too Large" });
      return;
    }

    console.error("request error:", err);
    if (!res.headersSent) {
      sendJson(res, 500, { error: "Internal Server Error" });
    }
  }
});


server.listen(PORT, HOST, () => {
  console.log(`listening on http://${HOST}:${PORT}`);
});