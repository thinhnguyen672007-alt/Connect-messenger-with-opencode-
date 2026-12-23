import { pingRedis } from "./redis.js";
import type { RedisPingLike } from "./redis.js";
import type { SqliteStore } from "./store.js";

export type ReadinessState = "ok" | "down" | "not_configured";

export type Readiness = {
  ready: boolean;
  checks: {
    db: "ok" | "down";
    redis: ReadinessState;
    sender: string;
  };
};

export type ReadinessOptions = {
  sender?: string;
  timeoutMs?: number;
};

export async function checkReadiness(
  store: Pick<SqliteStore, "size">,
  redis?: RedisPingLike,
  { sender = "disabled", timeoutMs = 500 }: ReadinessOptions = {},
): Promise<Readiness> {
  let db: "ok" | "down" = "ok";
  try {
    void store.size;
  } catch {
    db = "down";
  }

  const redisState: ReadinessState = redis
    ? (await pingRedis(redis, timeoutMs))
      ? "ok"
      : "down"
    : "not_configured";

  return {
    ready: db === "ok" && redisState !== "down",
    checks: { db, redis: redisState, sender },
  };
}
