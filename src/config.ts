  export type QueueConfig = {
      redisUrl: string | undefined;
      backoffMs: number;
      throttleMs: number;
      reconcileMs: number;
      maxAttempts: number;
    };

    const DEFAULTS = {
      backoffMs: 5000,
      throttleMs: 60000,
      reconcileMs: 30000,
      maxAttempts: 3,
    };

    function parsePositiveInt(raw: string | undefined, fallback: number, name: string): 
  number {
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

    function parseRedisUrl(raw: string | undefined): string | undefined {
      if (raw === undefined || raw === "") return undefined;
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

    export function loadQueueConfig(env: NodeJS.ProcessEnv = process.env): QueueConfig {
      return {
        redisUrl: parseRedisUrl(env.REDIS_URL),
        backoffMs: parsePositiveInt(env.SEND_BACKOFF_MS, DEFAULTS.backoffMs, 
  "SEND_BACKOFF_MS"),
        throttleMs: parsePositiveInt(env.SEND_THROTTLE_MS, DEFAULTS.throttleMs, 
  "SEND_THROTTLE_MS"),
        reconcileMs: parsePositiveInt(env.RECONCILE_MS, DEFAULTS.reconcileMs, 
  "RECONCILE_MS"),
        maxAttempts: parsePositiveInt(
          env.OUTBOX_MAX_ATTEMPTS,
          DEFAULTS.maxAttempts,
          "OUTBOX_MAX_ATTEMPTS",
        ),
      };
    }