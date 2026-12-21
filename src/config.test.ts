  import assert from "node:assert/strict";
    import { loadQueueConfig } from "./config.js";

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
      loadQueueConfig({ REDIS_URL: "rediss://user:pass@redis.example.com:6380" 
  }).redisUrl,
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

    console.log("config ok");