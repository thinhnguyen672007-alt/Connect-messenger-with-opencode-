# P7 checklist: Redis + BullMQ outbound queue

Goal: move the outbound send path to Redis + BullMQ. BullMQ carries only
delivery, the inbound queue stays in memory, and SQLite remains the source
of truth. Redis is chosen to learn real background job systems; a SQLite
queue table would be enough at this scale.

## Setup (done by hand, not automated)
- [x] Run Redis in Docker: `docker run -d --name redis -p 6379:6379 redis`
- [x] Verify: `docker exec redis redis-cli ping` returns `PONG`
- [x] Drill: `SET`/`GET` survives `docker restart messenger-redis`
  (AOF + named volume + `--maxmemory-policy noeviction`, port bound to 127.0.0.1)

## Code
- [x] Add `bullmq` and `ioredis` dependencies
- [x] Queue module: create the delivery queue, enqueue one job per outbox row
  (jobId `send-<outboxId>` — BullMQ 6 rejects `:` in custom ids)
- [x] Worker: process delivery jobs one by one through the existing sender
- [x] Retry failed deliveries with exponential backoff, capped attempts
- [x] Dead letter state stays inspectable in SQLite after final failure
- [x] Config via env: Redis URL, max attempts, backoff base delay
- [x] Graceful shutdown: close worker and Redis connection on SIGTERM

## Tests
- [x] Enqueue then deliver: job processed once, outbox row marked sent
- [x] Transient failure: job retries with backoff and eventually succeeds
- [x] Permanent failure: job lands in dead letter state, row stays visible
- [x] Duplicate enqueue of the same outbox row does not double-send
- [x] Existing suites still pass: parser, db, store, queue, worker, sender

## Docs
- [x] README: P7 status, Redis env vars, how to run Redis locally
- [x] CHANGELOG: P7 entry

## First hands-on step
Run Redis locally and confirm it answers PONG before any queue code.
The install and first run are done by hand, not automated.
