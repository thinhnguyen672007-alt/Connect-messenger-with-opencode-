import assert from "node:assert/strict";
import { loadConfig, loadQueueConfig } from "./config.js";

function captureError(env: NodeJS.ProcessEnv, pattern: RegExp): void {
  let threw = false;
  try {
    loadQueueConfig(env);
  } catch (err) {
    threw = true;
    assert.ok(err instanceof Error, "throws Error");
    assert.match(err.message, pattern);
  }
  assert.ok(threw, "expected loadQueueConfig to throw");
}

function captureConfigError(env: NodeJS.ProcessEnv, pattern: RegExp): void {
  let threw = false;
  try {
    loadConfig(env);
  } catch (err) {
    threw = true;
    assert.ok(err instanceof Error, "throws Error");
    assert.match(err.message, pattern);
  }
  assert.ok(threw, "expected loadConfig to throw");
}

assert.deepEqual(loadQueueConfig({}), {
  redisUrl: undefined,
  backoffMs: 5000,
  throttleMs: 60000,
  reconcileMs: 30000,
  maxAttempts: 3,
});

assert.deepEqual(
  loadQueueConfig({
    REDIS_URL: "redis://127.0.0.1:6379",
    SEND_BACKOFF_MS: "2500",
    SEND_THROTTLE_MS: "120000",
    RECONCILE_MS: "10000",
    OUTBOX_MAX_ATTEMPTS: "5",
  }),
  {
    redisUrl: "redis://127.0.0.1:6379",
    backoffMs: 2500,
    throttleMs: 120000,
    reconcileMs: 10000,
    maxAttempts: 5,
  },
);

assert.equal(
  loadQueueConfig({ REDIS_URL: "" }).redisUrl,
  undefined,
  "empty REDIS_URL is treated as unset",
);
assert.equal(
  loadQueueConfig({ SEND_BACKOFF_MS: "" }).backoffMs,
  5000,
  "empty numeric value falls back to default",
);
assert.equal(
  loadQueueConfig({ REDIS_URL: "rediss://user:pass@redis.example.com:6380" }).redisUrl,
  "rediss://user:pass@redis.example.com:6380",
);

captureError({ REDIS_URL: "http://127.0.0.1:6379" }, /REDIS_URL/);
captureError({ REDIS_URL: "not a url" }, /REDIS_URL/);
captureError({ REDIS_URL: "redis://" }, /REDIS_URL/);
captureError({ SEND_BACKOFF_MS: "abc" }, /SEND_BACKOFF_MS/);
captureError({ SEND_BACKOFF_MS: "0" }, /SEND_BACKOFF_MS/);
captureError({ SEND_THROTTLE_MS: "-1" }, /SEND_THROTTLE_MS/);
captureError({ RECONCILE_MS: "1.5" }, /RECONCILE_MS/);
captureError({ OUTBOX_MAX_ATTEMPTS: "99999999999999999999" }, /OUTBOX_MAX_ATTEMPTS/);

const optional = { metaAppId: undefined, pageId: undefined, ownerPsid: undefined, pairingCode: undefined, opencodePassword: undefined };
const baseEnv = { VERIFY_TOKEN: "verify-1", APP_SECRET: "secret-1" };

assert.deepEqual(loadConfig(baseEnv), {
  ...optional,
  host: "127.0.0.1",
  port: 3000,
  verifyToken: "verify-1",
  appSecret: "secret-1",
  opencodeUrl: undefined,
  opencodeTimeoutMs: 60000,
  pageAccessToken: undefined,
  fbGraphUrl: "https://graph.facebook.com/v25.0",
  fbTimeoutMs: 15000,
  outboxPollMs: 1000,
  dbPath: "./data.db",
  workerDelayMs: 0,
  logLevel: "info",
  queue: {
    redisUrl: undefined,
    backoffMs: 5000,
    throttleMs: 60000,
    reconcileMs: 30000,
    maxAttempts: 3,
  },
});

assert.deepEqual(
  loadConfig({
    ...baseEnv,
    HOST: "0.0.0.0",
    PORT: "3100",
    OPENCODE_URL: "http://127.0.0.1:4096/",
    OPENCODE_TIMEOUT_MS: "1234",
    PAGE_ACCESS_TOKEN: "page-token",
    FB_GRAPH_URL: "http://127.0.0.1:4098/",
    FB_TIMEOUT_MS: "2222",
    OUTBOX_POLL_MS: "250",
    DB_PATH: "/tmp/test.db",
    WORKER_DELAY_MS: "25",
    LOG_LEVEL: "DEBUG",
    REDIS_URL: "redis://127.0.0.1:6379/2",
    SEND_BACKOFF_MS: "100",
    SEND_THROTTLE_MS: "200",
    RECONCILE_MS: "300",
    OUTBOX_MAX_ATTEMPTS: "4",
  }),
  {
    ...optional,
    host: "0.0.0.0",
    port: 3100,
    verifyToken: "verify-1",
    appSecret: "secret-1",
    opencodeUrl: "http://127.0.0.1:4096",
    opencodeTimeoutMs: 1234,
    pageAccessToken: "page-token",
    fbGraphUrl: "http://127.0.0.1:4098",
    fbTimeoutMs: 2222,
    outboxPollMs: 250,
    dbPath: "/tmp/test.db",
    workerDelayMs: 25,
    logLevel: "debug",
    queue: {
      redisUrl: "redis://127.0.0.1:6379/2",
      backoffMs: 100,
      throttleMs: 200,
      reconcileMs: 300,
      maxAttempts: 4,
    },
  },
);

const emptyOptional = loadConfig({
  ...baseEnv,
  PAGE_ACCESS_TOKEN: "",
  OPENCODE_URL: "",
  FB_GRAPH_URL: "",
  LOG_LEVEL: "",
  DB_PATH: "   ",
  WORKER_DELAY_MS: "",
  PORT: "",
  HOST: "",
});
assert.equal(emptyOptional.host, "127.0.0.1");
assert.equal(emptyOptional.pageAccessToken, undefined);
assert.equal(emptyOptional.opencodeUrl, undefined);
assert.equal(emptyOptional.fbGraphUrl, "https://graph.facebook.com/v25.0");
assert.equal(emptyOptional.logLevel, "info");
assert.equal(emptyOptional.dbPath, "./data.db");
assert.equal(emptyOptional.workerDelayMs, 0);
assert.equal(emptyOptional.port, 3000);

captureConfigError({ APP_SECRET: "secret-1" }, /VERIFY_TOKEN/);
captureConfigError({ VERIFY_TOKEN: "   ", APP_SECRET: "secret-1" }, /VERIFY_TOKEN/);
captureConfigError({ VERIFY_TOKEN: "verify-1" }, /APP_SECRET/);
captureConfigError({ ...baseEnv, PORT: "abc" }, /PORT/);
captureConfigError({ ...baseEnv, PORT: "0" }, /PORT/);
captureConfigError({ ...baseEnv, PORT: "70000" }, /PORT/);
captureConfigError({ ...baseEnv, HOST: "bad host" }, /HOST/);
captureConfigError({ ...baseEnv, OPENCODE_URL: "ftp://127.0.0.1" }, /OPENCODE_URL/);
captureConfigError({ ...baseEnv, OPENCODE_URL: "not a url" }, /OPENCODE_URL/);
captureConfigError({ ...baseEnv, FB_GRAPH_URL: "not a url" }, /FB_GRAPH_URL/);
captureConfigError({ ...baseEnv, OPENCODE_TIMEOUT_MS: "abc" }, /OPENCODE_TIMEOUT_MS/);
captureConfigError({ ...baseEnv, FB_TIMEOUT_MS: "0" }, /FB_TIMEOUT_MS/);
captureConfigError({ ...baseEnv, OUTBOX_POLL_MS: "-1" }, /OUTBOX_POLL_MS/);
captureConfigError({ ...baseEnv, WORKER_DELAY_MS: "1.5" }, /WORKER_DELAY_MS/);
captureConfigError({ ...baseEnv, WORKER_DELAY_MS: "-1" }, /WORKER_DELAY_MS/);
captureConfigError({ ...baseEnv, LOG_LEVEL: "verbose" }, /LOG_LEVEL/);
captureConfigError({ ...baseEnv, REDIS_URL: "http://127.0.0.1:6379" }, /REDIS_URL/);
captureConfigError({ ...baseEnv, OUTBOX_MAX_ATTEMPTS: "x" }, /OUTBOX_MAX_ATTEMPTS/);

captureConfigError({ ...baseEnv, OPENCODE_URL: "http://user:secret@localhost" }, /OPENCODE_URL/);
captureConfigError({ ...baseEnv, OPENCODE_URL: "http://localhost", APP_SECRET: "dev_app_secret" }, /APP_SECRET/);

console.log("config ok");
