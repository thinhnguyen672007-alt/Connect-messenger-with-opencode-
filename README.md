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

Where it stands today: the full round trip works. The webhook verifies and parses incoming messages, duplicates are filtered out in SQLite, an in-memory queue plus worker feeds each message to OpenCode (one session per message, `build` agent), and an outbox sender delivers the reply through the Send API. Two parts switch on only when configured: without `OPENCODE_URL` the worker runs in stub mode, and without `PAGE_ACCESS_TOKEN` replies stay `pending` in the outbox instead of being sent. The next step is moving the outbound send path to Redis + BullMQ (see Status).

## Endpoints

- `GET /health` -> `{ "status": "ok" }`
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
- [ ] Redis + BullMQ for the outbound send path — retry with backoff and a dead-letter queue, SQLite stays the source of truth
- [ ] Observability and config hardening
- [ ] Public URL and Meta app dashboard setup (go live)
- [ ] Dockerize the whole stack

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
| `OUTBOX_POLL_MS` | no | How often the sender polls the outbox |
| `OUTBOX_MAX_ATTEMPTS` | no | Max delivery attempts before a row is marked `failed` |
| `DB_PATH` | no | SQLite database file location |
| `WORKER_DELAY_MS` | no | Worker pacing between jobs |
| `PORT` | no | Not read from env yet; the server listens on `3000` |

## Test

```bash
npm test   # all suites: parser, db, store, queue, worker, opencode, messenger, sender
```

Smoke checks against a running server:

```bash
curl -s http://127.0.0.1:3000/health
curl -s "http://127.0.0.1:3000/webhook?hub.mode=subscribe&hub.verify_token=<redacted>"
```

## Next phase

Phase 7 moves the outbound send path to Redis + BullMQ: BullMQ carries only delivery, the inbound queue stays in memory, and SQLite remains the source of truth. Failed deliveries stay inspectable as a dead-letter state in SQLite instead of disappearing into the queue backend.

Redis is not strictly required at this scale, a SQLite queue table could work. It is chosen on purpose to learn how real systems run background jobs, retries and dead letter queues.
