import { isLogLevel } from "./logger.js";
import type { LogLevel } from "./logger.js";

export type QueueConfig = {
  redisUrl: string | undefined;
  backoffMs: number;
  throttleMs: number;
  reconcileMs: number;
  maxAttempts: number;
};

export type Config = {
  pageId?: string;
  ownerPsid?: string;
  pairingCode?: string;
  metaAppId?: string;
  opencodePassword?: string;
  host: string;
  port: number;
  verifyToken: string;
  appSecret: string;
  opencodeUrl: string | undefined;
  opencodeTimeoutMs: number;
  pageAccessToken: string | undefined;
  fbGraphUrl: string;
  fbTimeoutMs: number;
  outboxPollMs: number;
  dbPath: string;
  workerDelayMs: number;
  logLevel: LogLevel;
  queue: QueueConfig;
};

const QUEUE_DEFAULTS = {
  backoffMs: 5000,
  throttleMs: 60000,
  reconcileMs: 30000,
  maxAttempts: 3,
};

const DEFAULTS = {
  host: "127.0.0.1",
  port: 3000,
  opencodeTimeoutMs: 60000,
  fbGraphUrl: "https://graph.facebook.com/v25.0",
  fbTimeoutMs: 15000,
  outboxPollMs: 1000,
  dbPath: "./data.db",
  workerDelayMs: 0,
  logLevel: "info" as LogLevel,
};

function parsePositiveInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a positive integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new Error(`${name} must be a positive integer`);
  }
  return value;
}

function parseNonNegativeInt(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${name} must be a non-negative integer`);
  }
  return value;
}

function parseRequiredString(raw: string | undefined, name: string): string {
  if (raw === undefined || raw.trim() === "") {
    throw new Error(`${name} is required`);
  }
  return raw;
}

function parseOptionalString(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  return raw;
}

function parseHost(raw: string | undefined): string {
  if (raw === undefined || raw === "") return DEFAULTS.host;
  const value = raw.trim();
  if (!value || /\s/.test(value)) {
    throw new Error("HOST must be a hostname or IP without spaces");
  }
  return value;
}

function parseRedisUrl(raw: string | undefined): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error("REDIS_URL must be a valid redis:// or rediss:// URL");
  }
  if ((url.protocol !== "redis:" && url.protocol !== "rediss:") || !url.hostname) {
    throw new Error("REDIS_URL must be a valid redis:// or rediss:// URL");
  }
  return raw;
}

function parseOptionalHttpUrl(raw: string | undefined, name: string): string | undefined {
  if (raw === undefined || raw.trim() === "") return undefined;
  const trimmed = raw.trim();
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(`${name} must be a valid http:// or https:// URL`);
  }
  if ((url.protocol !== "http:" && url.protocol !== "https:") || !url.hostname) {
    throw new Error(`${name} must be a valid http:// or https:// URL`);
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error(`${name} must not contain credentials, query or fragment`);
  }
  return trimmed.replace(/\/+$/, "");
}

function parseLogLevel(raw: string | undefined): LogLevel {
  if (raw === undefined || raw === "") return DEFAULTS.logLevel;
  const value = raw.toLowerCase();
  if (!isLogLevel(value)) {
    throw new Error("LOG_LEVEL must be one of debug, info, warn, error");
  }
  return value;
}

export function loadQueueConfig(env: NodeJS.ProcessEnv = process.env): QueueConfig {
  return {
    redisUrl: parseRedisUrl(env.REDIS_URL),
    backoffMs: parsePositiveInt(env.SEND_BACKOFF_MS, QUEUE_DEFAULTS.backoffMs, "SEND_BACKOFF_MS"),
    throttleMs: parsePositiveInt(env.SEND_THROTTLE_MS, QUEUE_DEFAULTS.throttleMs, "SEND_THROTTLE_MS"),
    reconcileMs: parsePositiveInt(env.RECONCILE_MS, QUEUE_DEFAULTS.reconcileMs, "RECONCILE_MS"),
    maxAttempts: parsePositiveInt(
      env.OUTBOX_MAX_ATTEMPTS,
      QUEUE_DEFAULTS.maxAttempts,
      "OUTBOX_MAX_ATTEMPTS",
    ),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const port = parsePositiveInt(env.PORT, DEFAULTS.port, "PORT");
  if (port < 1 || port > 65535) {
    throw new Error("PORT must be in range from 1 to 65535");
  }
  const dbPath = env.DB_PATH === undefined || env.DB_PATH.trim() === "" ? DEFAULTS.dbPath : env.DB_PATH;

  const opencodeUrl = parseOptionalHttpUrl(env.OPENCODE_URL, "OPENCODE_URL");
  const pageAccessToken = parseOptionalString(env.PAGE_ACCESS_TOKEN);
  const appSecret = parseRequiredString(env.APP_SECRET, "APP_SECRET");
  const verifyToken = parseRequiredString(env.VERIFY_TOKEN, "VERIFY_TOKEN");
  if (opencodeUrl || pageAccessToken) {
    if (appSecret === "dev_app_secret" || verifyToken === "dev_verify_token") {
      throw new Error("Replace sample APP_SECRET and VERIFY_TOKEN before connecting");
    }
  }
  return {
    metaAppId: parseOptionalString(env.META_APP_ID)?.trim(),
    pageId: parseOptionalString(env.PAGE_ID)?.trim(),
    ownerPsid: parseOptionalString(env.OWNER_PSID)?.trim(),
    pairingCode: parseOptionalString(env.PAIRING_CODE)?.trim(),
    opencodePassword: parseOptionalString(env.OPENCODE_SERVER_PASSWORD),
    host: parseHost(env.HOST),
    port,
    verifyToken,
    appSecret,
    opencodeUrl,
    opencodeTimeoutMs: parsePositiveInt(
      env.OPENCODE_TIMEOUT_MS,
      DEFAULTS.opencodeTimeoutMs,
      "OPENCODE_TIMEOUT_MS",
    ),
    pageAccessToken,
    fbGraphUrl:
      parseOptionalHttpUrl(env.FB_GRAPH_URL, "FB_GRAPH_URL") ?? DEFAULTS.fbGraphUrl,
    fbTimeoutMs: parsePositiveInt(env.FB_TIMEOUT_MS, DEFAULTS.fbTimeoutMs, "FB_TIMEOUT_MS"),
    outboxPollMs: parsePositiveInt(env.OUTBOX_POLL_MS, DEFAULTS.outboxPollMs, "OUTBOX_POLL_MS"),
    dbPath,
    workerDelayMs: parseNonNegativeInt(
      env.WORKER_DELAY_MS,
      DEFAULTS.workerDelayMs,
      "WORKER_DELAY_MS",
    ),
    logLevel: parseLogLevel(env.LOG_LEVEL),
    queue: loadQueueConfig(env),
  };
}
