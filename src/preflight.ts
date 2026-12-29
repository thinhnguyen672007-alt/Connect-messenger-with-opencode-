import { OpenCodeClient } from "./opencode.js";
import { loadConfig } from "./config.js";
import type { Config } from "./config.js";
import { pingRedis, probeRedis } from "./redis.js";
import type { RedisPingLike } from "./redis.js";

export type PreflightStatus = "ok" | "warn" | "fail";

export type PreflightResult = {
  name: string;
  status: PreflightStatus;
  detail: string;
};

export type PreflightOptions = {
  env?: NodeJS.ProcessEnv;
  publicUrl?: string;
  fetchImpl?: typeof fetch;
  redis?: RedisPingLike;
  timeoutMs?: number;
};

export type PreflightReport = {
  ok: boolean;
  results: PreflightResult[];
};

function scrub(value: string, secret?: string): string {
  if (!secret) return value;
  return value.split(secret).join("[redacted]");
}

async function fetchWithTimeout(
  fetchImpl: typeof fetch,
  url: string,
  timeoutMs: number,
  token?: string,
): Promise<Response> {
  return fetchImpl(url, {
    signal: AbortSignal.timeout(timeoutMs),
    redirect: "error",
    headers: token ? { authorization: `Bearer ${token}` } : undefined,
  });
}

async function readJson(res: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const value = (await res.json()) as unknown;
    return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

type GraphError = { code?: unknown; message?: unknown };

function graphErrorMessage(body: Record<string, unknown> | undefined, status: number, token: string): string {
  const error = body?.error as GraphError | undefined;
  if (error) {
    const code = error.code === undefined ? "?" : String(error.code);
    return `Graph error ${code}: ${scrub(String(error.message ?? ""), token)}`;
  }
  return `HTTP ${status}`;
}

function parsePublicUrl(raw: string): string | undefined {
  try {
    const parsed = new URL(raw);
    if (
      parsed.protocol !== "https:" ||
      parsed.pathname !== "/" || parsed.search || parsed.hash ||
      !parsed.hostname ||
      parsed.username ||
      parsed.password
    ) {
      return undefined;
    }
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

export async function runPreflight(options: PreflightOptions = {}): Promise<PreflightReport> {
  const env = options.env ?? process.env;
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 2500;
  const results: PreflightResult[] = [];

  let config: Config;
  try {
    config = loadConfig(env);
  } catch (err) {
    return {
      ok: false,
      results: [
        {
          name: "env.config",
          status: "fail",
          detail: err instanceof Error ? err.message : String(err),
        },
      ],
    };
  }

  results.push({ name: "env.verify_token", status: "ok", detail: "set" });
  results.push({ name: "env.app_secret", status: "ok", detail: "set" });
  if (config.pageAccessToken) {
    results.push({ name: "env.page_access_token", status: "ok", detail: "set" });
  } else {
    results.push({
      name: "env.page_access_token",
      status: "fail",
      detail: "PAGE_ACCESS_TOKEN is not set (required to send replies to Messenger)",
    });
  }

  for (const [key, value] of Object.entries({
    PAGE_ID: config.pageId, META_APP_ID: config.metaAppId,
    OWNER_PSID: config.ownerPsid, OPENCODE_SERVER_PASSWORD: config.opencodePassword,
  })) {
    results.push({
      name: `env.${key.toLowerCase()}`,
      status: value ? "ok" : "fail",
      detail: value ? "set" : `${key} is missing`,
    });
  }

  if (config.opencodeUrl) {
    results.push({ name: "env.opencode_url", status: "ok", detail: "set" });
    const client = new OpenCodeClient(config.opencodeUrl, {
      fetchImpl, password: config.opencodePassword,
    });
    const healthy = await client.healthy(timeoutMs);
    results.push({
      name: "opencode.health", status: healthy ? "ok" : "fail",
      detail: healthy ? "OpenCode 1.x online" : "check OpenCode 1.x, OPENCODE_URL and password",
    });
  } else {
    results.push({
      name: "env.opencode_url",
      status: "fail",
      detail: "OPENCODE_URL is not set; the worker runs in stub mode and creates no replies",
    });
  }

  if (!config.queue.redisUrl) {
    results.push({ name: "redis", status: "ok", detail: "not configured (poll sender active)" });
  } else {
    const reachable = options.redis
      ? await pingRedis(options.redis, timeoutMs)
      : (await probeRedis(config.queue.redisUrl, { timeoutMs })) === "yes";
    results.push(
      reachable
        ? { name: "redis", status: "ok", detail: "reachable" }
        : { name: "redis", status: "fail", detail: "REDIS_URL is set but Redis is unreachable" },
    );
  }

  const localBase = `http://127.0.0.1:${config.port}`;
  try {
    const res = await fetchWithTimeout(fetchImpl, `${localBase}/health`, timeoutMs);
    const body = await readJson(res);
    if (res.status === 200 && body?.status === "ok") {
      results.push({ name: "local.health", status: "ok", detail: `200 ${localBase}/health` });
    } else {
      results.push({ name: "local.health", status: "fail", detail: `unexpected response HTTP ${res.status}` });
    }
  } catch {
    results.push({
      name: "local.health",
      status: "fail",
      detail: `cannot reach ${localBase}; start the server with npm run dev`,
    });
  }

  try {
    const res = await fetchWithTimeout(fetchImpl, `${localBase}/ready`, timeoutMs);
    const body = await readJson(res);
    if (res.status === 200 && body?.ready === true) {
      const checks = body.checks as { sender?: unknown } | undefined;
      const enabled = checks?.sender === "poll" || checks?.sender === "bullmq";
      results.push({
        name: "local.ready", status: enabled ? "ok" : "fail",
        detail: enabled ? `ready (sender=${checks?.sender})` : "sender disabled; check .env and restart",
      });
    } else {
      results.push({
        name: "local.ready",
        status: "fail",
        detail: `HTTP ${res.status} ready=${String(body?.ready)} checks=${JSON.stringify(body?.checks ?? null)}`,
      });
    }
  } catch {
    results.push({ name: "local.ready", status: "fail", detail: `cannot reach ${localBase}/ready` });
  }

  if (!options.publicUrl) {
    results.push({
      name: "public.url",
      status: "warn",
      detail: "no --url provided; tunnel endpoint not verified",
    });
  } else {
    const publicBase = parsePublicUrl(options.publicUrl);
    if (!publicBase) {
      results.push({
        name: "public.url",
        status: "fail",
        detail: "use the HTTPS origin only, without /webhook, credentials or query",
      });
    } else {
      try {
        const res = await fetchWithTimeout(fetchImpl, `${publicBase}/health`, timeoutMs);
        const body = await readJson(res);
        if (res.status === 200 && body?.status === "ok") {
          results.push({ name: "public.health", status: "ok", detail: `200 ${publicBase}/health` });
        } else {
          results.push({ name: "public.health", status: "fail", detail: `unexpected response HTTP ${res.status}` });
        }
      } catch {
        results.push({ name: "public.health", status: "fail", detail: "cannot reach public URL" });
      }

      const challenge = `p9-preflight-${Date.now()}`;
      try {
        const url =
          `${publicBase}/webhook?hub.mode=subscribe` +
          `&hub.verify_token=${encodeURIComponent(config.verifyToken)}` +
          `&hub.challenge=${encodeURIComponent(challenge)}`;
        const res = await fetchWithTimeout(fetchImpl, url, timeoutMs);
        const text = await res.text();
        if (res.status === 200 && text === challenge) {
          results.push({
            name: "public.webhook_verify",
            status: "ok",
            detail: "public GET /webhook verify handshake returned the challenge",
          });
        } else {
          results.push({
            name: "public.webhook_verify",
            status: "fail",
            detail: `HTTP ${res.status}; expected the challenge (check VERIFY_TOKEN and callback path /webhook)`,
          });
        }
      } catch {
        results.push({
          name: "public.webhook_verify",
          status: "fail",
          detail: "cannot reach the public webhook endpoint",
        });
      }
    }
  }

  if (config.pageAccessToken) {
    const token = config.pageAccessToken;
    try {
      const res = await fetchWithTimeout(
        fetchImpl,
        `${config.fbGraphUrl}/me?fields=id,name`,
        timeoutMs, token,
      );
      const body = await readJson(res);
      if (res.status === 200 && typeof body?.id === "string") {
        const name = typeof body.name === "string" ? body.name : "page";
        results.push({
          name: "graph.me",
          status: body.id === config.pageId ? "ok" : "fail",
          detail: body.id === config.pageId ? `Page token valid (${name}, id=${body.id})`
            : `PAGE_ID does not match token (id=${body.id})`,
        });
        try {
          const subRes = await fetchWithTimeout(
            fetchImpl,
            `${config.fbGraphUrl}/me/subscribed_apps`,
            timeoutMs, token,
          );
          const subBody = await readJson(subRes);
          const subError = subBody?.error as GraphError | undefined;
          const apps = Array.isArray(subBody?.data) ? subBody.data : [];
          const app = apps.find((item) => item?.id && item.id === config.metaAppId);
          if (subRes.status === 200 && !subError && app) {
            const fields = app.subscribed_fields;
            const known = Array.isArray(fields);
            const messages = known && fields.includes("messages");
            results.push({
              name: "graph.page_subscription",
              status: messages ? "ok" : known ? "fail" : "warn",
              detail: messages ? "app subscribed to messages" : "verify messages in the app dashboard",
            });
          } else if (subError) {
            results.push({
              name: "graph.page_subscription",
              status: "fail",
              detail: graphErrorMessage(subBody, subRes.status, token),
            });
          } else {
            results.push({
              name: "graph.page_subscription",
              status: "fail",
              detail:
                "META_APP_ID not found on this Page; subscribe the correct app in Meta dashboard",
            });
          }
        } catch {
          results.push({
            name: "graph.page_subscription",
            status: "fail",
            detail: "cannot reach Graph API for subscribed_apps",
          });
        }
      } else {
        results.push({
          name: "graph.me",
          status: "fail",
          detail: graphErrorMessage(body, res.status, token),
        });
        results.push({
          name: "graph.page_subscription",
          status: "fail",
          detail: "skipped until the token is valid",
        });
      }
    } catch {
      results.push({ name: "graph.me", status: "fail", detail: "cannot reach Graph API" });
      results.push({
        name: "graph.page_subscription",
        status: "fail",
        detail: "skipped until the token is valid",
      });
    }
  } else {
    results.push({ name: "graph.me", status: "fail", detail: "skipped: PAGE_ACCESS_TOKEN is not set" });
    results.push({
      name: "graph.page_subscription",
      status: "fail",
      detail: "skipped: PAGE_ACCESS_TOKEN is not set",
    });
  }

  return { ok: results.every((result) => result.status !== "fail"), results };
}
