# Changelog

A running log of what each phase of this learning project added. The README
Status section tracks the same ground as a checklist; this file keeps the
history in one place.

## Phase 11 — Dockerize the whole stack (done 2026-12-24)

- `HOST` env (default `127.0.0.1`, validated at boot) so the container can bind
  `0.0.0.0`; server listens on `config.host`.
- `Dockerfile`: multi-stage `node:22-bookworm-slim` (npm ci + tsc build, runtime
  `--omit=dev` + dist, non-root `node`, `/health` HEALTHCHECK, `node
  dist/server.js`) and `.dockerignore`.
- `compose.yml`: `app` + internal `redis` (AOF, `noeviction`, named volumes
  `app-data`/`redis-data`); Redis not published; app published on
  `127.0.0.1:${APP_PORT:-3000}:3000`; waits for Redis healthy; compose
  healthcheck on `/ready`; env interpolated from `.env`/shell.
- `scripts/fake-opencode.ts` + `scripts/fake-graph.ts` accept `FAKE_HOST` for
  container-to-host checks.
- `scripts/p11-check.ts`: build + compose up, container `/health`/`/ready`,
  signed POST through host.docker.internal fakes, JSON `mid` trace, non-root
  uid, Docker healthcheck healthy, replay dedupe, bad signature 403, SIGTERM
  exit 0, `down -v` cleanup.
- `docs/p11-checklist.md`: run steps, verified checkpoint and notes (host
  services via `host.docker.internal`, volumes, APISIX combined compose).

## Phase 10 — APISIX gateway (optional, done 2026-12-24)

- `infra/apisix/config.yaml` + `infra/apisix/apisix.yaml`: APISIX 3.20
  standalone data plane (YAML config provider, admin disabled) on port 9080;
  routes `/health`, `/ready`, `/webhook` to `127.0.0.1:3000`; JSON access log
  with `requestId`.
- Plugins: `request-id` (`X-Request-Id`, included in response, propagated to
  server JSON logs as `requestId`) and `limit-req` per `remote_addr` with
  `nodelay` and 429 rejection.
- `compose.apisix.yml`: `apache/apisix:3.20.0-debian` with `network_mode: host`
  and `:ro,Z` config mounts (Fedora SELinux).
- `scripts/p10-check.ts`: gateway `/health` + `/ready`, verify handshake,
  signed POST full pipeline, replay dedupe, bad signature 403, request-id log
  correlation, 120-request burst rate-limit mix (403/429) and graceful
  shutdown.
- `docs/p10-checklist.md`: run steps, verified checkpoint, SELinux/#END/host
  network/tunnel notes and rate-limit caveat behind tunnels.

## Phase 9 — Public URL + Meta dashboard (tooling ready; manual gate pending)

- `src/preflight.ts` + `scripts/p9-preflight.ts`: validates live readiness —
  env presence, local `/health` + `/ready`, public `/health` and GET `/webhook`
  verify handshake, Page token via Graph `/me`, Page subscription via
  `/me/subscribed_apps`; results never print secrets and token errors are
  scrubbed.
- `scripts/p9-tunnel.sh`: cloudflared quick tunnel helper to `PORT` (default
  3000). Smoke-tested: public HTTPS `/health` 200, verify handshake returns the
  challenge, wrong verify token returns 403. Quick-tunnel DNS can take ~10s to
  propagate and the hostname changes per restart.
- `docs/p9-checklist.md`: manual Meta dashboard steps (callback URL, verify
  token, `messages` subscription, Page subscription), real-message checkpoint,
  troubleshooting and security notes.
- Manual gate not yet completed: real Page token / Meta dashboard setup and one
  real Messenger message end to end.

## Phase 8 — Observability and config (done 2026-12-22)

- `src/logger.ts`: single-line JSON logs (`ts`, `level`, `msg`, structured
  fields); info/debug to stdout, warn/error to stderr; `LOG_LEVEL` filtering;
  child loggers with base fields.
- Secret redaction in the logger: configured secrets (app secret, verify token,
  page token, Redis URL password) are scrubbed from messages and fields;
  sensitive keys and `access_token=` / `Bearer` patterns are masked; Errors are
  turned into scrubbed `{ name, message, stack }`.
- `loadConfig` validates the full env at boot: required `VERIFY_TOKEN` and
  `APP_SECRET`, `PORT` bounds, numeric timeouts/attempts, HTTP/Redis URLs and
  `LOG_LEVEL`; invalid config exits 1 with a JSON `config error`.
- `/ready` reports `{ ready, checks: { db, redis, sender } }`, pinging Redis
  with a bounded timeout when configured; `/health` stays liveness-only.
- Trace by `mid`: webhook accepted/duplicate, worker processed, opencode reply,
  outbox sent/failed/expired carry `mid` (and `outboxId`) fields; server now
  wires the BullMQ send queue into the inbound worker producer fast path.
- `scripts/p8-check.ts`: end-to-end trace by mid, `/health` + `/ready`,
  Redis-down `/ready` 503, invalid-config exit 1, and no secret values in logs.
- Older checkpoint scripts updated to parse JSON webhook summary fields.

## Phase 7 — Redis + BullMQ outbound queue (done 2026-12-22)

- When `REDIS_URL` is set, the outbound send path runs on Redis + BullMQ;
  SQLite `outbox` remains the single source of truth and the inbound path stays
  in memory.
- Jobs carry only `{ v: 1, outboxId }` with deterministic jobId
  `send-<outboxId>` (BullMQ 6 rejects `:` in custom ids).
- The reconciler re-enqueues pending outbox rows at startup and every
  `RECONCILE_MS`; deterministic jobIds prevent duplicate work.
- The send worker re-checks pending state, the 24h window and the credential
  guard at execution time, mirrors attempts/last_error to SQLite, retries
  retryable errors with exponential backoff, fails permanent errors, pauses the
  queue for Graph 4/613, and halts on Graph 190 without touching rows; startup
  resumes the queue.
- DLQ tooling: `scripts/dlq.ts list` and `scripts/dlq.ts requeue <outboxId>`;
  BullMQ failed jobs are retained for inspection.
- Dual mode: `REDIS_URL` unset keeps the Phase 6 poll sender; Redis down leaves
  rows pending with no poll fallback and startup logs `redis reachable: no`.
- Startup logs `messenger sender: bullmq` vs
  `redis: not configured, poll sender active`; graceful shutdown closes worker
  and Redis connection with a bounded timeout.
- Drills `scripts/p7-drills.ts` (7 acceptance drills, including SIGKILL after
  Graph 200 and 190 on job 3 of 10) and `scripts/bullmq-check.ts` (server round
  trip + Redis-down startup).
- Honesty clause: at this scale BullMQ is a curriculum choice; a
  `next_attempt_at` column plus the poller would suffice.

## Phase 6 — Messenger Send API (done 2026-12-05)

- Outbox sender polls `pending` rows in SQLite and delivers replies through
  the Messenger Send API when `PAGE_ACCESS_TOKEN` is set.
- Long replies are split at 1900 characters.
- Send errors are classified retryable vs permanent; a Graph error 190 halts
  the sender without burning delivery attempts.

## Phase 5 — OpenCode over HTTP

- The worker dispatches each message to OpenCode over HTTP, one session per
  message, using the `build` agent.
- The reply is stored in the outbox as `pending` in the same transaction that
  marks the message processed.
- Without `OPENCODE_URL` the worker runs in stub mode.

## Phase 4 — SQLite persistence

- Dedupe marks and messages persist in SQLite and survive restarts.
- Accepting a message is a single transaction, durable via the `mid`
  PRIMARY KEY.

## Phase 3 — In-memory queue and worker

- The webhook enqueues and ACKs fast; a worker processes messages
  sequentially in the background.
- A full queue answers 503 so Meta redelivers instead of the message being
  lost.

## Phase 2 — Dedupe

- Duplicate deliveries are filtered by message `mid` (in-memory map with a
  24h TTL at first, later the SQLite PRIMARY KEY of Phase 4).
- Replayed deliveries are skipped and still ACK 200.

## Phases 0–1 — Webhook foundation

- `GET /health` and the `GET /webhook` verification handshake.
- Raw body reader with a 1 MB cap.
- `POST /webhook` with HMAC-SHA256 signature verification against
  `APP_SECRET`, then parsing of incoming message events.

## Documentation

- 2026-12-06: README refreshed.
- 2026-12-07: `.env.example` synced with every variable the code reads.
- 2026-12-08: README gained the Phase 7 (Redis + BullMQ) next-phase note.
- 2026-12-22: README Phase 7 section, env table, honesty clause and
  crash-behaviour table; `docs/p7-checklist.md` completed.
- 2026-12-22: README Phase 8 section, `/ready`, `PORT`/`LOG_LEVEL` env;
  `docs/p8-checklist.md` completed.
- 2026-12-24: Phase 9 preflight tool, tunnel helper, go-live checklist and
  public HTTPS tunnel smoke test (manual Meta dashboard gate pending).
- 2026-12-24: Phase 10 optional APISIX gateway (compose, routes, request-id,
  rate-limit) and `p10-check.ts`; `docs/p10-checklist.md` completed.
- 2026-12-24: Phase 11 Dockerize stack (Dockerfile, compose app + Redis,
  `HOST` env, fake `FAKE_HOST`, `p11-check.ts`); `docs/p11-checklist.md`
  completed.
