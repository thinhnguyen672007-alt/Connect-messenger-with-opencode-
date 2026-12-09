# Changelog

A running log of what each phase of this learning project added. The README
Status section tracks the same ground as a checklist; this file keeps the
history in one place.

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
