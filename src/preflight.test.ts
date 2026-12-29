import assert from "node:assert/strict";
import { runPreflight } from "./preflight.js";

const VERIFY = "verify-secret";
const APP = "app-secret";
const PAGE = "page-secret";

const baseEnv = {
  VERIFY_TOKEN: VERIFY,
  APP_SECRET: APP,
  PAGE_ACCESS_TOKEN: PAGE,
  OPENCODE_URL: "http://127.0.0.1:4096",
  PORT: "3000",
  PAGE_ID: "PAGE_1",
  META_APP_ID: "app-1",
  OWNER_PSID: "user-1",
  OPENCODE_SERVER_PASSWORD: "test-password",
};

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function textResponse(body: string, status = 200): Response {
  return new Response(body, { status });
}

type Handler = (url: URL) => Response | Promise<Response>;

function fakeFetch(handler: Handler): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? new URL(input) : input instanceof URL ? input : new URL(input.url);
    if (url.hostname === "graph.facebook.com") {
      assert.equal(new Headers(init?.headers).get("authorization"), `Bearer ${PAGE}`);
      assert.ok(!url.searchParams.has("access_token"));
    }
    if (url.port === "4096") {
      assert.equal(new Headers(init?.headers).get("authorization"),
        "Basic " + Buffer.from("opencode:test-password").toString("base64"));
    }
    return handler(url);
  }) as unknown as typeof fetch;
}

function defaultHandler(url: URL): Response {
  if (url.hostname === "127.0.0.1" && url.port === "3000") {
    if (url.pathname === "/health") return jsonResponse({ status: "ok" });
    if (url.pathname === "/ready") {
      return jsonResponse({ ready: true, checks: { db: "ok", redis: "not_configured", sender: "poll" } });
    }
  }
  if (url.port === "4096" && url.pathname === "/global/health") {
    return jsonResponse({ healthy: true, version: "1.19.0" });
  }
  if (url.hostname === "public.example.com") {
    if (url.pathname === "/health") return jsonResponse({ status: "ok" });
    if (url.pathname === "/webhook") {
      if (url.searchParams.get("hub.mode") !== "subscribe") return textResponse("Forbidden", 403);
      if (url.searchParams.get("hub.verify_token") !== VERIFY) return textResponse("Forbidden", 403);
      return textResponse(url.searchParams.get("hub.challenge") ?? "");
    }
  }
  if (url.hostname === "graph.facebook.com") {
    if (url.pathname === "/v25.0/me") {
      return jsonResponse({ id: "PAGE_1", name: "Test Page" });
    }
    if (url.pathname === "/v25.0/me/subscribed_apps") {
      return jsonResponse({ data: [{ id: "app-1", subscribed_fields: ["messages"] }] });
    }
  }
  return jsonResponse({ error: "not found" }, 404);
}

try {
  const report = await runPreflight({
    env: baseEnv,
    publicUrl: "https://public.example.com/",
    fetchImpl: fakeFetch(defaultHandler),
  });
  assert.equal(report.ok, true, "healthy setup passes preflight");
  const names = report.results.map((result) => result.name);
  for (const expected of [
    "env.verify_token",
    "env.app_secret",
    "env.page_access_token",
    "env.opencode_url",
    "redis",
    "local.health",
    "local.ready",
    "public.health",
    "public.webhook_verify",
    "graph.me",
    "graph.page_subscription",
  ]) {
    assert.ok(names.includes(expected), `missing check ${expected}`);
  }
  assert.ok(report.results.every((result) => result.status !== "fail"));
  const serialized = JSON.stringify(report);
  assert.ok(!serialized.includes(VERIFY), "report must not include verify token");
  assert.ok(!serialized.includes(APP), "report must not include app secret");
  assert.ok(!serialized.includes(PAGE), "report must not include page token");

  const noPublic = await runPreflight({
    env: baseEnv,
    fetchImpl: fakeFetch(defaultHandler),
  });
  assert.equal(noPublic.ok, true, "missing --url is only a warning");
  assert.equal(noPublic.results.find((r) => r.name === "public.url")?.status, "warn");

  const missingTokenAndOpencode = await runPreflight({
    env: { VERIFY_TOKEN: VERIFY, APP_SECRET: APP, PORT: "3000" },
    fetchImpl: fakeFetch(defaultHandler),
  });
  assert.equal(missingTokenAndOpencode.ok, false);
  assert.equal(
    missingTokenAndOpencode.results.find((r) => r.name === "env.page_access_token")?.status,
    "fail",
  );
  assert.equal(
    missingTokenAndOpencode.results.find((r) => r.name === "env.opencode_url")?.status,
    "fail",
  );
  assert.equal(missingTokenAndOpencode.results.find((r) => r.name === "graph.me")?.status, "fail");

  const badConfig = await runPreflight({
    env: { VERIFY_TOKEN: VERIFY },
    fetchImpl: fakeFetch(defaultHandler),
  });
  assert.equal(badConfig.ok, false);
  assert.equal(badConfig.results.length, 1);
  assert.equal(badConfig.results[0].name, "env.config");
  assert.match(badConfig.results[0].detail, /APP_SECRET/);

  const badRedis = await runPreflight({
    env: { ...baseEnv, REDIS_URL: "redis://127.0.0.1:6379" },
    fetchImpl: fakeFetch(defaultHandler),
    redis: {
      status: "reconnecting",
      ping: async () => {
        throw new Error("should not be called");
      },
    },
  });
  assert.equal(badRedis.ok, false);
  assert.equal(badRedis.results.find((r) => r.name === "redis")?.status, "fail");

  const badPublic = await runPreflight({
    env: baseEnv,
    publicUrl: "https://public.example.com",
    fetchImpl: fakeFetch((url) => {
      if (url.hostname === "public.example.com" && url.pathname === "/webhook") {
        return textResponse("Forbidden", 403);
      }
      return defaultHandler(url);
    }),
  });
  assert.equal(badPublic.ok, false);
  const publicCheck = badPublic.results.find((r) => r.name === "public.webhook_verify");
  assert.equal(publicCheck?.status, "fail");
  assert.ok(!JSON.stringify(badPublic).includes(VERIFY));

  const badToken = await runPreflight({
    env: baseEnv,
    fetchImpl: fakeFetch((url) => {
      if (url.hostname === "graph.facebook.com" && url.pathname === "/v25.0/me") {
        return jsonResponse(
          { error: { code: 190, message: `Invalid OAuth access token ${PAGE}` } },
          400,
        );
      }
      return defaultHandler(url);
    }),
  });
  assert.equal(badToken.ok, false);
  const graphCheck = badToken.results.find((r) => r.name === "graph.me");
  assert.equal(graphCheck?.status, "fail");
  assert.match(graphCheck?.detail ?? "", /Graph error 190/);
  assert.match(graphCheck?.detail ?? "", /\[redacted\]/);
  assert.ok(!graphCheck?.detail?.includes(PAGE));

  const serverDown = await runPreflight({
    env: baseEnv,
    fetchImpl: fakeFetch((url) => {
      if (url.hostname === "127.0.0.1") throw new Error("connection refused");
      return defaultHandler(url);
    }),
  });
  assert.equal(serverDown.ok, false);
  assert.equal(serverDown.results.find((r) => r.name === "local.health")?.status, "fail");
  assert.equal(serverDown.results.find((r) => r.name === "local.ready")?.status, "fail");

  const noSubscription = await runPreflight({
    env: baseEnv,
    fetchImpl: fakeFetch((url) => {
      if (url.pathname === "/v25.0/me/subscribed_apps") return jsonResponse({ data: [] });
      return defaultHandler(url);
    }),
  });
  assert.equal(noSubscription.ok, false);
  assert.equal(
    noSubscription.results.find((r) => r.name === "graph.page_subscription")?.status,
    "fail",
  );

  const badPublicUrl = await runPreflight({
    env: baseEnv,
    publicUrl: "ftp://example.com",
    fetchImpl: fakeFetch(defaultHandler),
  });
  assert.equal(badPublicUrl.results.find((r) => r.name === "public.url")?.status, "fail");

  for (const override of [{ META_APP_ID: "wrong" }, { PAGE_ID: "wrong" }, { OWNER_PSID: "" }]) {
    const check = await runPreflight({ env: { ...baseEnv, ...override }, fetchImpl: fakeFetch(defaultHandler) });
    assert.equal(check.ok, false);
  }
  for (const url of ["http://public.example.com", "https://public.example.com/webhook"]) {
    const check = await runPreflight({ env: baseEnv, publicUrl: url, fetchImpl: fakeFetch(defaultHandler) });
    assert.equal(check.ok, false);
  }
  const unavailable = await runPreflight({
    env: baseEnv,
    fetchImpl: fakeFetch((url) => {
      if (url.port === "4096") return textResponse("unauthorized", 401);
      if (url.pathname === "/ready") return jsonResponse({ ready: true, checks: { sender: "disabled" } });
      if (url.pathname.endsWith("/subscribed_apps")) return jsonResponse({ data: [{ id: "app-1", subscribed_fields: ["feed"] }] });
      return defaultHandler(url);
    }),
  });
  for (const key of ["opencode.health", "local.ready", "graph.page_subscription"]) {
    assert.equal(unavailable.results.find((r) => r.name === key)?.status, "fail");
  }
  assert.ok(!JSON.stringify(unavailable).includes("test-password"));
  console.log("preflight ok");
} catch (err) {
  console.error(err);
  process.exitCode = 1;
}
