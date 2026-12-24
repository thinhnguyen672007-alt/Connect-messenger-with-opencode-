# Messenger to OpenCode

A learning project in backend engineering with Node.js and TypeScript: receive requests from Facebook Messenger through a webhook, hand the work to OpenCode, and send the result back to the user.

The server is intentionally built on raw `node:http` (no framework) to learn what happens under the hood.

## How it works

The idea is simple: I send a message to a Messenger bot, the bot passes it to OpenCode, OpenCode does the work, and the result comes back to the same chat.

```
Messenger -> Meta webhook -> this server -> OpenCode -> reply to Messenger
```

Step by step:

1. I send a message to the bot on Messenger.
2. Meta forwards the message to this server as a webhook request. Before trusting it, the server verifies the signature Meta sends with the request, using the app secret and the raw body, so random requests from the internet get rejected.
3. The server reads the message text and turns it into a task for OpenCode.
4. OpenCode runs the task and returns the result.
5. The server sends the result back to me through the Messenger Send API.

Where it stands today: the full round trip works. The webhook verifies and parses incoming messages, duplicates are filtered out in SQLite, an in-memory queue plus worker feeds each message to OpenCode (one session per message, `build` agent), and an outbox sender delivers the reply through the Send API. Three parts switch on only when configured: without `OPENCODE_URL` the worker runs in stub mode, without `PAGE_ACCESS_TOKEN` replies stay `pending` in the outbox instead of being sent, and when `REDIS_URL` is set the outbound send path moves to Redis + BullMQ (otherwise the Phase 6 poll sender runs). Phase 8 is done (JSON logs, config validation, `/ready`, trace by `mid`); the next step is exposing the server on a public HTTPS URL and wiring the Meta dashboard (see Status).

## Endpoints

- `GET /health` -> `{ "status": "ok" }` (liveness; always 200 while the process is up)
- `GET /ready` -> readiness `{ ready, checks: { db, redis, sender } }`; 200 when SQLite is readable and Redis (if configured) answers, otherwise 503
- `GET /webhook` -> Meta verify handshake (`hub.mode`, `hub.verify_token`, `hub.challenge`)
- `POST /webhook` -> signature-verified event intake; ACKs 200 fast, or 503 when the queue is full so Meta redelivers

## Status

- [x] `GET /health`
- [x] `GET /webhook` verification handshake
- [x] Raw body reader with a 1 MB cap (groundwork for signature checks)
- [x] `POST /webhook` with HMAC-SHA256 signature verification (`APP_SECRET`)
- [x] Parse incoming message events
- [x] Dedupe by `mid` (SQLite PRIMARY KEY; started as an in-memory map with a 24h TTL) — replayed deliveries are skipped, still ACK 200
- [x] In-memory queue + worker — webhook enqueues and ACKs fast, worker processes sequentially in the background (503 when the queue is full, so Meta redelivers)
- [x] SQLite persistence — dedupe marks and messages survive restarts (single-transaction accept, durable via PRIMARY KEY)
- [x] Dispatch to OpenCode over HTTP — per-message session with the `build` agent, reply stored in the outbox as `pending` in the same transaction that marks the message processed (enabled when `OPENCODE_URL` is set; otherwise the worker runs in stub mode)
- [x] Reply to the user through the Messenger Send API — an outbox sender polls pending rows and delivers them (enabled when `PAGE_ACCESS_TOKEN` is set; long replies split at 1900 characters, errors classified retryable/permanent, a Graph 190 halts the sender without burning attempts)
- [x] Redis + BullMQ for the outbound send path — retry with backoff and a dead-letter queue, SQLite stays the source of truth (`REDIS_URL` unset keeps the poll sender)
- [x] Observability and config hardening — JSON logs with secret redaction, startup env validation, `/health`, `/ready`, trace one `mid` from webhook to send
- [ ] Public URL and Meta app dashboard setup (go live) — preflight tool, tunnel helper and `docs/p9-checklist.md` ready; manual Meta dashboard + real-message checkpoint pending
- [x] Dockerize the whole stack — multi-stage image (non-root `node`, healthcheck) and `compose.yml` app + internal Redis with named volumes; containerized webhook checkpoint verified
- [x] APISIX gateway (optional) — reverse proxy, per-IP rate limit (`limit-req`, 429) and `X-Request-Id` propagated to app logs; webhook through gateway verified locally

## Setup

```bash
cp .env.example .env
npm install
npm run dev
```

## Env

| Name | Required | Purpose |
|---|---|---|
| `VERIFY_TOKEN` | yes | Meta webhook verification token |
| `APP_SECRET` | yes | Meta app secret; verifies the HMAC-SHA256 signature on `POST /webhook` |
| `OPENCODE_URL` | no | OpenCode server URL; enables dispatch (without it the worker runs in stub mode) |
| `OPENCODE_TIMEOUT_MS` | no | Timeout for OpenCode calls |
| `PAGE_ACCESS_TOKEN` | no | Page token for the Send API; enables the outbox sender |
| `FB_GRAPH_URL` | no | Graph API base URL override |
| `FB_TIMEOUT_MS` | no | Timeout for Graph API calls |
| `OUTBOX_POLL_MS` | no | How often the poll sender scans the outbox (poll mode only) |
| `OUTBOX_MAX_ATTEMPTS` | no | Max delivery attempts (poll sender and BullMQ job attempts) |
| `REDIS_URL` | no | Redis for BullMQ outbound send path; unset = Phase 6 poll sender, no Redis connection |
| `SEND_BACKOFF_MS` | no | Base exponential retry delay for BullMQ send jobs (default 5000) |
| `SEND_THROTTLE_MS` | no | Queue pause length after Graph 4/613 rate limit (default 60000) |
| `RECONCILE_MS` | no | Reconciler sweep interval for pending outbox rows (default 30000) |
| `DB_PATH` | no | SQLite database file location |
| `WORKER_DELAY_MS` | no | Worker pacing between jobs |
| `HOST` | no | Bind address (default `127.0.0.1`; compose sets `0.0.0.0`) |
| `PORT` | no | Server listen port (default `3000`) |
| `LOG_LEVEL` | no | JSON log level: `debug`, `info`, `warn`, `error` (default `info`) |
| `PUBLIC_URL` | no | Tunnel URL used only by `scripts/p9-preflight.ts` when `--url` is omitted |

## Test

```bash
npm test   # all suites: parser, config, logger, redis, readiness, send-queue, db, store, queue, worker, reconciler, opencode, messenger, sender, send-worker
```

Checkpoint scripts (the Phase 7–8 ones need Redis on `127.0.0.1:6379`):

```bash
npx tsx scripts/replay-check.ts      # Phase 2 dedupe
npx tsx scripts/queue-check.ts       # Phase 3 queue + worker
npx tsx scripts/restart-check.ts     # Phase 4 SQLite restart durability
npx tsx scripts/opencode-check.ts    # Phase 5 OpenCode dispatch
npx tsx scripts/send-check.ts        # Phase 6 Send API, poll sender
npx tsx scripts/bullmq-check.ts      # Phase 7 Send API, BullMQ sender + startup modes
npx tsx scripts/p7-drills.ts         # Phase 7 drills 1-7
npx tsx scripts/p8-check.ts          # Phase 8 JSON logs, trace by mid, readiness, redaction
npx tsx scripts/p9-preflight.ts --url https://<tunnel>  # Phase 9 go-live preflight (needs tunnel + Meta token)
npx tsx scripts/p10-check.ts          # Phase 10 APISIX gateway checkpoint (needs gateway + Redis)
npx tsx scripts/p11-check.ts          # Phase 11 containerized stack checkpoint (needs Docker)
```

Smoke checks against a running server:

```bash
curl -s http://127.0.0.1:3000/health
curl -s "http://127.0.0.1:3000/webhook?hub.mode=subscribe&hub.verify_token=<redacted>"
```

## Redis + BullMQ (Phase 7)

Run Redis locally:

```bash
docker run -d --name messenger-redis --restart unless-stopped \
  -p 127.0.0.1:6379:6379 \
  -v messenger-redis-data:/data \
  redis:7-alpine redis-server --appendonly yes --maxmemory-policy noeviction
```

Then set `REDIS_URL=redis://127.0.0.1:6379` in `.env`. AOF plus `noeviction` matter because queue jobs are data that must survive, not a cache.

How the outbound send path works:

- SQLite `outbox` remains the single source of truth. BullMQ carries delivery only; payload is `{ v: 1, outboxId }` and the jobId is `send-<outboxId>` (BullMQ rejects `:` in custom ids).
- The producer tries to enqueue right after writing the reply; the reconciler is the guarantee: it re-enqueues every `pending` row at startup and every `RECONCILE_MS`.
- The worker re-reads the row and no-ops unless it is still `pending`. It applies the Phase 6 rules at execution time: 24h response window, credential guard, split at 1900 code points, sent only on HTTP 200 with `message_id`.
- Retryable errors mirror `attempts` and `last_error` to the row and retry with exponential backoff (`OUTBOX_MAX_ATTEMPTS`, `SEND_BACKOFF_MS`). Permanent errors mark the row `failed`. Graph 4/613 pauses the queue for `SEND_THROTTLE_MS`. Graph 190 pauses the queue, records nothing on any row, and startup `resume()` acknowledges a fixed token.
- Dead letter: terminal truth is `outbox.status = 'failed'` plus `last_error`; BullMQ failed jobs are retained for inspection. `tsx scripts/dlq.ts list` shows failed rows; `tsx scripts/dlq.ts requeue <outboxId>` resets a row to pending and the reconciler re-enqueues it.
- Dual mode: `REDIS_URL` unset keeps the Phase 6 poll sender with no Redis connection (`redis: not configured, poll sender active`). `REDIS_URL` set but Redis unreachable logs `redis reachable: no`, never blocks startup, and has no poll fallback (that would double-send); rows stay pending until Redis returns or the var is unset and the server restarted.
- Graceful shutdown on SIGTERM/SIGINT closes the worker and queue, then disconnects Redis, bounded so a dead Redis cannot block exit.

Honesty clause: at this scale BullMQ is a curriculum choice, not an engineering necessity — a `next_attempt_at` column plus the poller would solve the same problem. It is here to learn delayed jobs, backoff, stalled-job recovery and DLQ semantics on the tool the industry uses. Duplicates under at-least-once delivery are bounded and detected, never claimed to be zero.

| Failure | What happens |
|---|---|
| Server crash before enqueue | reconciler re-enqueues the pending row |
| Server crash after Graph 200, before SQLite update | the send repeats once, row converges to `sent` |
| Redis down or flushed | pending rows stay `pending`, no poll fallback, reconciler drains after Redis returns |
| Graph 190 | queue paused, no row changes, restart resumes after fixing `PAGE_ACCESS_TOKEN` |

## Observability and config (Phase 8)

- **JSON logs**: every server/module log is one JSON object per line with `ts`, `level`, `msg` and structured fields. `info`/`debug` go to stdout, `warn`/`error` to stderr; `LOG_LEVEL` filters output.
- **Secret redaction**: `APP_SECRET`, `VERIFY_TOKEN`, `PAGE_ACCESS_TOKEN` and a Redis URL password are scrubbed from messages and fields. Sensitive keys (`token`, `secret`, `password`, `authorization`, …) are replaced with `[redacted]`, and generic `access_token=...` / `Bearer ...` patterns are masked too. `tokens` counts stay visible.
- **Env validation at boot**: `loadConfig` validates `VERIFY_TOKEN` and `APP_SECRET` as required, bounds `PORT`, parses all numeric timeouts/attempts, validates HTTP/Redis URLs and `LOG_LEVEL`. Invalid config logs a JSON `config error` on stderr and exits 1.
- **`/health`** is liveness (200 while the process runs). **`/ready`** checks SQLite (`store.size`) and, when a Redis connection is active, pings Redis with a short timeout; it returns 200 `ready` or 503 `not_ready` with `checks: { db, redis, sender }`. `redis` is `not_configured` in poll mode.
- **Trace by mid**: `webhook accepted` / `webhook duplicate skipped`, `worker processed`, `opencode reply`, `outbox sent`, `outbox send failed` and `outbox expired` logs carry `mid` (and `outboxId` once the row exists), so one message can be followed end to end by `mid`. `scripts/p8-check.ts` asserts that trace, JSON validity, readiness and the absence of secret values in logs.

## Going live (Phase 9)

Full checklist: `docs/p9-checklist.md`. The tooling is ready; the Meta dashboard + real-message checkpoint is the manual gate.

1. Fill `.env`: `VERIFY_TOKEN` (long random), `APP_SECRET` (App Settings → Basic), `PAGE_ACCESS_TOKEN` (Page token with `pages_messaging`; add `pages_manage_metadata` to check subscriptions), `OPENCODE_URL` (real OpenCode, not stub), optional `REDIS_URL`.
2. Start the server (`npm run dev`) and check `/health` and `/ready` locally.
3. Start a public HTTPS tunnel: `scripts/p9-tunnel.sh` (cloudflared quick tunnel to `PORT`, default 3000). Copy the `https://<random>.trycloudflare.com` URL. Quick-tunnel DNS can take ~10s to appear, and the hostname changes on each restart — update the Meta callback URL if you restart it.
4. Meta dashboard → Messenger → Settings → Webhooks: callback URL `https://<tunnel>/webhook`, verify token `VERIFY_TOKEN`, click Verify and save; subscribe fields `messages`; connect the Page and subscribe the app to the Page (`POST /v21.0/<PAGE_ID>/subscribed_apps` or the dashboard).
5. Run `npx tsx scripts/p9-preflight.ts --url https://<tunnel>`; it checks env presence, local `/health` + `/ready`, public `/health` + webhook verify handshake, Page token via Graph `/me`, and Page subscription via `/me/subscribed_apps` (secrets never printed).
6. Send a real Messenger message to the Page and follow one `mid` through the JSON logs: `webhook accepted` → `worker processed` → `opencode reply` → `outbox sent`; the reply should arrive in Messenger and `/ready` should stay 200.

## APISIX gateway (Phase 10, optional)

`compose.apisix.yml` + `infra/apisix/{config.yaml,apisix.yaml}` run APISIX 3.20 in standalone mode (no etcd, admin disabled) on port 9080 in front of the server on `127.0.0.1:3000`.

- Routes: `/health`, `/ready`, `/webhook` → upstream `127.0.0.1:3000`.
- Plugins: `request-id` (sets/returns `X-Request-Id`; the server logs it as `requestId` on webhook events) and `limit-req` (per `remote_addr`, `nodelay`, rejected with 429; `/webhook` 20 req/s burst 40, health/ready 50 burst 100).
- Gateway access log is JSON with `requestId`, status, path, method and upstream. Webhook raw body and HMAC signature pass through unchanged.

```bash
docker compose -f compose.apisix.yml up -d     # needs apache/apisix:3.20.0-debian (pull or tag local image)
npm run dev
npx tsx scripts/p10-check.ts                   # gateway checkpoint (Redis DB 11)
docker compose -f compose.apisix.yml down
```

Checkpoint verified: gateway `/health` + `/ready` 200; GET `/webhook` verify handshake returns the challenge; signed POST reaches `outbox sent`; replay sends no second Graph request; bad signature 403; `X-Request-Id` matches between response and server logs; 120-request burst gets a 403/429 mix; SIGTERM exits 0. Full notes (SELinux `:ro,Z`, `#END`, host network, tunnel to 9080, rate-limit caveat behind tunnels): `docs/p10-checklist.md`.

## Docker (Phase 11)

`Dockerfile` is a multi-stage build on `node:22-bookworm-slim`: the build stage runs `npm ci` + `tsc`; the runtime stage installs `--omit=dev`, copies `dist/`, runs as the non-root `node` user (uid 1000), has a `HEALTHCHECK` on `/health`, and starts with `node dist/server.js`.

`compose.yml` runs `app` + an internal `redis` (redis:7-alpine, AOF, `noeviction`; named volumes `app-data` and `redis-data`). Redis is not published to the host; the app is published only on `127.0.0.1:${APP_PORT:-3000}:3000`, waits for Redis healthy, uses `/ready` as its compose healthcheck, and gets `HOST=0.0.0.0` and `REDIS_URL=${DOCKER_REDIS_URL:-redis://redis:6379}`. Other env vars are interpolated from `.env` or shell env (shell wins).

```bash
docker compose up -d --build
curl -s http://127.0.0.1:3000/health
curl -s http://127.0.0.1:3000/ready
docker compose logs -f app
npx tsx scripts/p11-check.ts   # isolated project, port 3310
docker compose down            # add -v to delete app-data + redis-data
```

Checkpoint verified: image builds (~347 MB); container `/health` and `/ready` 200; signed POST reaches `outbox sent` through fake host OpenCode/Graph via `host.docker.internal`; JSON trace carries `mid` + `outboxId`; container runs as non-root uid 1000; Docker healthcheck turns `healthy`; replay sends no second Graph request; bad signature 403; SIGTERM exits 0; `docker compose down -v` cleans up. Host services must be addressed as `host.docker.internal` (e.g. `OPENCODE_URL=http://host.docker.internal:4096`). Combine with APISIX: `docker compose -f compose.yml -f compose.apisix.yml up -d --build`. Full notes: `docs/p11-checklist.md`.

## Next phase

All planned phases are implemented. The remaining manual gate is Phase 9's real Messenger message end to end (see `docs/p9-checklist.md`); Phase 10 (APISIX gateway) and Phase 11 (Docker stack) are verified locally against fake services.
