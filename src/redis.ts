import { Redis } from "ioredis";

export type RedisProbeResult = "yes" | "no";

export type RedisPingLike = {
  status: string;
  ping(): Promise<unknown>;
};

export function createRedisConnection(url: string): Redis {
  return new Redis(url, {
    maxRetriesPerRequest: null,
    enableReadyCheck: false,
  });
}

export async function pingRedis(conn: RedisPingLike, timeoutMs = 500): Promise<boolean> {
  if (conn.status !== "ready") return false;
  try {
    await withTimeout(conn.ping(), timeoutMs);
    return true;
  } catch {
    return false;
  }
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new Error("redis probe timed out")), timeoutMs);
  });
  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function probeRedis(url: string, { timeoutMs = 2000 } = {}): Promise<RedisProbeResult> {
  const conn = new Redis(url, {
    lazyConnect: true,
    connectTimeout: timeoutMs,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null,
    enableOfflineQueue: false,
  });
  conn.on("error", () => {});
  try {
    await withTimeout(
      conn.connect().then(() => conn.ping()),
      timeoutMs,
    );
    return "yes";
  } catch {
    return "no";
  } finally {
    conn.disconnect();
  }
}
