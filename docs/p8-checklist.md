# P8 checklist: Observability and config

Goal: make the server observable and its configuration safe — structured JSON
logs, secret redaction, validated env at boot, `/health` + `/ready`, and one
traceable path for a message by `mid` from webhook to send.

## Code
- [x] `src/logger.ts` — JSON lines with `ts`, `level`, `msg`, structured
  fields; stdout for info/debug, stderr for warn/error; `LOG_LEVEL` filter;
  child loggers
- [x] Redact secrets in messages, fields, nested objects and Errors; mask
  sensitive keys, `access_token=...` and `Authorization: Bearer ...`
- [x] `loadConfig` validates required env (`VERIFY_TOKEN`, `APP_SECRET`),
  `PORT` bounds, numeric timeouts/attempts, HTTP/Redis URLs and `LOG_LEVEL`;
  invalid config exits 1 with a JSON error
- [x] `GET /health` stays liveness-only (200)
- [x] `GET /ready` checks SQLite plus Redis ping when configured; 200 ready /
  503 not_ready with `checks: { db, redis, sender }`
- [x] Server passes the JSON logger adapter to sender/worker/reconciler/
  send-worker so module logs are structured
- [x] Trace by `mid`: webhook accepted/duplicate, worker processed, opencode
  reply, outbox sent/failed/expired include `mid` and `outboxId` fields
- [x] Inbound worker now receives the BullMQ send queue producer (fast-path
  enqueue wired in the server)

## Tests
- [x] `src/logger.test.ts` — levels, filter, child fields, redaction (secrets,
  sensitive keys, generic patterns, Errors), reserved keys
- [x] `src/config.test.ts` — full config defaults, overrides, empty optionals,
  missing required, malformed URLs/numbers, PORT bounds, LOG_LEVEL
- [x] `src/readiness.test.ts` — db ok/down, redis not_configured/ok/down,
  reconnecting skipped, ping failure/timeout bounded
- [x] `scripts/p8-check.ts` — JSON validity, trace one mid end to end,
  `/health` + `/ready` in BullMQ mode, Redis-down `/ready` 503, invalid config
  exit 1, no secret values in logs
- [x] All prior suites and checkpoints still pass

## Docs
- [x] README: Phase 8 section, `/ready`, `PORT`/`LOG_LEVEL` env, trace note
- [x] CHANGELOG: Phase 8 entry
