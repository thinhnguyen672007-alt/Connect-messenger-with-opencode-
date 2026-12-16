# P7 checklist: Redis + BullMQ outbound queue

Goal: move the outbound send path to Redis + BullMQ. BullMQ carries only
delivery, the inbound queue stays in memory, and SQLite remains the source
of truth. Redis is chosen to learn real background job systems; a SQLite
queue table would be enough at this scale.

## Setup (done by hand, not automated)
- [ ] Run Redis in Docker: `docker run -d --name redis -p 6379:6379 redis`
- [ ] Verify: `docker exec redis redis-cli ping` returns `PONG`

## Code
- [ ] Add `bullmq` and `ioredis` dependencies
- [ ] Queue module: create the delivery queue, enqueue one job per outbox row
- [ ] Worker: process delivery jobs one by one through the existing sender
- [ ] Retry failed deliveries with exponential backoff, capped attempts
- [ ] Dead letter state stays inspectable in SQLite after final failure
- [ ] Config via env: Redis URL, max attempts, backoff base delay
- [ ] Graceful shutdown: close worker and Redis connection on SIGTERM

## Tests
- [ ] Enqueue then deliver: job processed once, outbox row marked sent
- [ ] Transient failure: job retries with backoff and eventually succeeds
- [ ] Permanent failure: job lands in dead letter state, row stays visible
- [ ] Duplicate enqueue of the same outbox row does not double-send
- [ ] Existing suites still pass: parser, db, store, queue, worker, sender

## Docs
- [ ] README: P7 status, Redis env vars, how to run Redis locally
- [ ] CHANGELOG: P7 entry

## First hands-on step
Run Redis locally and confirm it answers PONG before any queue code.
The install and first run are done by hand, not automated.
