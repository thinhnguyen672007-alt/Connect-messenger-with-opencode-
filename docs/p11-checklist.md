# P11 checklist: Dockerize the whole stack

Goal: one image for the server (multi-stage, non-root, healthcheck) and a
compose stack with app + Redis; verify the webhook round trip inside the
container.

## Files (done)
- [x] `Dockerfile` — multi-stage `node:22-bookworm-slim`; build stage `npm ci`
  + `tsc`; runtime stage `npm ci --omit=dev`, `dist/`, runs as `node` (uid
  1000), `HEALTHCHECK` `/health`, `CMD node dist/server.js`
- [x] `.dockerignore` — excludes `node_modules`, `dist`, `.env`, `data.db*`,
  `docs`, `infra`, `scripts`, compose files, logs
- [x] `compose.yml` — `app` build + `redis` (redis:7-alpine, AOF,
  `--maxmemory-policy noeviction`), named volumes `app-data` and `redis-data`;
  Redis not published to the host; app published only on
  `127.0.0.1:${APP_PORT:-3000}:3000`; app waits for Redis healthy; compose
  healthcheck hits `/ready`; `HOST=0.0.0.0`,
  `REDIS_URL=${DOCKER_REDIS_URL:-redis://redis:6379}`; env values interpolated
  from `.env` / shell; `extra_hosts: host.docker.internal:host-gateway`
- [x] `HOST` config (default `127.0.0.1`, compose sets `0.0.0.0`) so the
  container can accept published traffic; `HOST` validated at boot
- [x] `scripts/fake-opencode.ts` + `scripts/fake-graph.ts` accept `FAKE_HOST`
  (default `127.0.0.1`) so the checkpoint can expose them to containers
- [x] `scripts/p11-check.ts` — containerized checkpoint (build, up, webhook,
  trace, healthcheck, non-root, replay/signature, graceful stop, teardown)

## Run
```bash
docker compose up -d --build
docker compose ps
curl -s http://127.0.0.1:3000/health
curl -s http://127.0.0.1:3000/ready
docker compose logs -f app
docker compose down            # keeps named volumes; use down -v to wipe data
npx tsx scripts/p11-check.ts   # isolated project messenger-p11-check, port 3310
```

## Checkpoint (verified locally)
- [x] Image builds (~347 MB) and app starts with bundled Redis
- [x] `/health` 200 and `/ready` 200 (`db: ok`, `redis: ok`, `sender: bullmq`)
- [x] Signed POST `/webhook` inside the container ACKs 200 and reaches fake host
  OpenCode + Graph through `host.docker.internal`
- [x] Container JSON logs show the full `mid` trace: `webhook accepted` →
  `worker processed` → `opencode reply` → `outbox sent` (with `outboxId`)
- [x] Container runs as non-root `node` (uid 1000)
- [x] Docker healthcheck becomes `healthy` (compose `/ready` healthcheck)
- [x] Replay POST does not send a second Graph request; bad signature gets 403
- [x] SIGTERM stops the container cleanly (exit code 0)
- [x] `docker compose down -v` removes containers and project volumes

## Notes
- Env vars come from the project `.env` (or shell env, which wins): set
  `VERIFY_TOKEN`, `APP_SECRET`, `PAGE_ACCESS_TOKEN`, optional `OPENCODE_URL`.
- Services running on the host must be addressed with `host.docker.internal`,
  not `127.0.0.1` (inside the container `127.0.0.1` is the container):
  e.g. `OPENCODE_URL=http://host.docker.internal:4096` when OpenCode runs on
  the host. Compose maps `host.docker.internal` via `extra_hosts` on Linux.
- `docker compose down -v` deletes `app-data` (SQLite) and `redis-data`; use
  plain `down` to keep them across container rebuilds.
- Combine with the optional APISIX gateway:
  `docker compose -f compose.yml -f compose.apisix.yml up -d --build` — APISIX
  is on host network and reaches the published `127.0.0.1:3000`; the app reaches
  Redis on the compose network.
- `node:sqlite` still prints the Node experimental warning on stderr.
