import http from "node:http";
import crypto from "node:crypto";
import { extractMessages } from "./meta/parser.js";
import { openDb } from "./db.js";
import { SqliteStore } from "./store.js";
import { MessageQueue } from "./queue.js";
import { Worker } from "./worker.js";
import type { OutboxEnqueuer } from "./worker.js";
import { OpenCodeClient } from "./opencode.js";
import { MessengerClient } from "./messenger.js";
import { OutboxSender } from "./sender.js";
import { loadConfig } from "./config.js";
import type { Config } from "./config.js";
import { createLogger } from "./logger.js";
import type { LogFn } from "./logger.js";
import { createRedisConnection, probeRedis } from "./redis.js";
import { SendQueue } from "./send-queue.js";
import { OutboxDelivery, SendWorker } from "./send-worker.js";
import { Reconciler } from "./reconciler.js";
import { checkReadiness } from "./readiness.js";

const HOST = "127.0.0.1";
const MAX_BODY_BYTES = 1024 * 1024;
const QUEUE_CAP = 1000;

const bootstrapLogger = createLogger();

function readConfig(): Config {
  try {
    return loadConfig(process.env);
  } catch (err) {
    bootstrapLogger.error(
      `config error: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(1);
  }
}

const config = readConfig();

function collectSecrets(): string[] {
  const secrets = [config.appSecret, config.verifyToken];
  if (config.pageAccessToken) secrets.push(config.pageAccessToken);
  if (config.queue.redisUrl) {
    try {
      const password = new URL(config.queue.redisUrl).password;
      if (password) secrets.push(decodeURIComponent(password));
    } catch {
      return secrets;
    }
  }
  return secrets;
}

const logger = createLogger({ level: config.logLevel, secrets: collectSecrets() });
const log: LogFn = (message, fields) => logger.info(message, fields);

const client = config.opencodeUrl
  ? new OpenCodeClient(config.opencodeUrl, {
      timeoutMs: config.opencodeTimeoutMs,
    })
  : undefined;

const db = openDb(config.dbPath);
const store = new SqliteStore(db);
const queue = new MessageQueue();

let redisConn: ReturnType<typeof createRedisConnection> | undefined;
let senderMode: "disabled" | "poll" | "bullmq" = "disabled";
let sendQueue: OutboxEnqueuer | undefined;
let stopMessaging: (() => Promise<void>) | undefined;

if (!config.pageAccessToken) {
  logger.info("messenger: not configured, outbox sender disabled");
} else {
  const messenger = new MessengerClient(config.fbGraphUrl, config.pageAccessToken, {
    timeoutMs: config.fbTimeoutMs,
  });

  if (!config.queue.redisUrl) {
    senderMode = "poll";
    logger.info("redis: not configured, poll sender active");
    const sender = new OutboxSender(store, messenger, {
      pollMs: config.outboxPollMs,
      maxAttempts: config.queue.maxAttempts,
      pageAccessToken: config.pageAccessToken,
      appSecret: config.appSecret,
      log,
    });
    logger.info(`messenger sender enabled, pending outbox: ${store.countPendingOutbox()}`);
    sender.start();
    stopMessaging = () => sender.stop();
  } else {
    senderMode = "bullmq";
    const redisUrl = config.queue.redisUrl;
    const redis = createRedisConnection(redisUrl);
    redisConn = redis;
    redis.on("error", (err: Error) => {
      logger.warn(`redis error: ${err.message}`, { error: err.message });
    });
    void probeRedis(redisUrl).then((result) => {
      logger.info(`redis reachable: ${result}`, { reachable: result === "yes" });
    });

    const deliveryQueue = new SendQueue({
      connection: redis,
      maxAttempts: config.queue.maxAttempts,
      backoffMs: config.queue.backoffMs,
    });
    sendQueue = deliveryQueue;
    const delivery = new OutboxDelivery(store, messenger, {
      maxAttempts: config.queue.maxAttempts,
      pageAccessToken: config.pageAccessToken,
      appSecret: config.appSecret,
      log,
    });
    const sendWorker = new SendWorker(delivery, deliveryQueue, {
      throttleMs: config.queue.throttleMs,
      log,
    });
    sendWorker.start(redis);
    const reconciler = new Reconciler(store, deliveryQueue, {
      intervalMs: config.queue.reconcileMs,
      log,
    });
    logger.info("messenger sender: bullmq");
    void deliveryQueue.resume().catch((err) => {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn(`queue resume failed: ${message}`, { error: message });
    });
    reconciler.start();

    stopMessaging = async () => {
      reconciler.stop();
      const cleanup = async () => {
        await sendWorker.stop();
        await deliveryQueue.close();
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

const inboundWorker = new Worker(queue, {
  delayMs: config.workerDelayMs,
  store,
  client,
  sendQueue,
  log,
});
inboundWorker.start();
logger.info(`accepted but unprocessed: ${store.countUnprocessed()}`, {
  unprocessed: store.countUnprocessed(),
});

if (config.opencodeUrl) {
  void (async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);
    try {
      await fetch(`${config.opencodeUrl}/session`, { signal: controller.signal });
      logger.info("opencode reachable: yes", { reachable: true });
    } catch {
      logger.info("opencode reachable: no", { reachable: false });
    } finally {
      clearTimeout(timer);
    }
  })();
} else {
  logger.info("opencode: not configured, worker in stub mode.");
}

if (stopMessaging) {
  const stop = () => {
    void stopMessaging!()
      .catch((err) => {
        const message = err instanceof Error ? err.message : String(err);
        logger.error(`messenger shutdown error: ${message}`, { error: message });
      })
      .finally(() => {
        process.exit(0);
      });
  };
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}

function sendJson(res: http.ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
}

function readRawBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;

    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error("BODY TOO LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function verifySignature(rawBody: Buffer, header: string | undefined, secret: string): boolean {
  if (!header?.startsWith("sha256=")) {
    return false;
  }

  const received = Buffer.from(header.slice("sha256=".length), "hex");
  const expected = crypto.createHmac("sha256", secret).update(rawBody).digest();

  if (received.length != expected.length) {
    return false;
  }

  return crypto.timingSafeEqual(received, expected);
}

const server = http.createServer(async (req, res) => {
  const requestIdHeader = req.headers["x-request-id"];
  const requestId = Array.isArray(requestIdHeader) ? requestIdHeader[0] : requestIdHeader;
  const requestFields = requestId ? { requestId } : {};
  try {
    const method = req.method ?? "GET";
    const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "localhost"}`);
    const pathname = url.pathname;

    if (method === "GET" && pathname === "/health") {
      sendJson(res, 200, { status: "ok" });
      return;
    }

    if (method === "GET" && pathname === "/ready") {
      const readiness = await checkReadiness(store, redisConn, { sender: senderMode });
      sendJson(res, readiness.ready ? 200 : 503, readiness);
      return;
    }

    if (method === "GET" && pathname === "/webhook") {
      const mode = url.searchParams.get("hub.mode");
      const token = url.searchParams.get("hub.verify_token");
      const challenge = url.searchParams.get("hub.challenge");

      if (mode === "subscribe" && token === config.verifyToken && challenge !== null) {
        res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
        res.end(challenge);
        return;
      }

      sendJson(res, 403, { error: "Forbidden" });
      return;
    }

    if (method === "POST" && pathname === "/webhook") {
      const rawBody = await readRawBody(req, MAX_BODY_BYTES);
      const sigHeader = req.headers["x-hub-signature-256"];
      const signature = Array.isArray(sigHeader) ? sigHeader[0] : sigHeader;

      if (!verifySignature(rawBody, signature, config.appSecret)) {
        logger.warn("webhook signature rejected", { path: pathname, ...requestFields });
        sendJson(res, 403, { error: "Forbidden" });
        return;
      }

      let payload: unknown;
      try {
        payload = JSON.parse(rawBody.toString("utf8"));
      } catch {
        logger.warn("webhook invalid json", { path: pathname, ...requestFields });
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
          logger.warn(`queue full, not marked: ${message.mid}`, {
            mid: message.mid,
            queueSize: queue.size,
            ...requestFields,
          });
          continue;
        }

        let fresh: boolean;
        try {
          fresh = store.accept(message);
        } catch (err) {
          storageFailed = true;
          logger.error("webhook storage failed", {
            mid: message.mid,
            error: err,
            ...requestFields,
          });
          break;
        }

        if (!fresh) {
          skipped++;
          logger.info("webhook duplicate skipped", { mid: message.mid, ...requestFields });
          continue;
        }

        queue.enqueue({ ...message, receivedAt: Date.now() });
        enqueued++;
        logger.info("webhook accepted", {
          mid: message.mid,
          senderId: message.senderId,
          pageId: message.pageId,
          ...requestFields,
        });
        inboundWorker.kick();
      }

      logger.info("webhook summary", {
        received: messages.length,
        enqueued,
        skipped,
        dropped,
        queueSize: queue.size,
        ...requestFields,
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

    logger.error("request error", {
      method: req.method,
      path: req.url?.split("?")[0],
      error: err,
      ...requestFields,
    });
    if (!res.headersSent) {
      sendJson(res, 500, { error: "Internal Server Error" });
    }
  }
});

server.listen(config.port, HOST, () => {
  logger.info(`listening on http://${HOST}:${config.port}`);
});
