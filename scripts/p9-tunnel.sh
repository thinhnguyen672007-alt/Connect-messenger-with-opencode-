#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${PORT:-}" && -f .env ]]; then
  PORT="$(node --env-file=.env -p 'process.env.PORT || 3000')"
fi
PORT="${PORT:-3000}"
if ! [[ "$PORT" =~ ^[0-9]{1,5}$ ]] || [[ "$PORT" == 4096 ]]; then
  echo "Use the webhook port, never the OpenCode port" >&2
  exit 1
fi
# Check the actual application before exposing a port.
node - "$PORT" <<'NODE'
const port = Number(process.argv[2]);
fetch(`http://127.0.0.1:${port}/ready`, { signal: AbortSignal.timeout(3000), redirect: "error" })
  .then(res => res.json())
  .then(body => {
    if (!body.ready || !body.checks?.sender || body.checks.db !== "ok") throw new Error();
  })
  .catch(() => {
    console.error("Không tìm thấy bot sẵn sàng. Kiểm tra PORT và chạy npm run dev trước.");
    process.exitCode = 1;
  });
NODE
BIN="${CLOUDFLARED:-cloudflared}"

if ! command -v "$BIN" >/dev/null 2>&1 && [ ! -x "$BIN" ]; then
  echo "cloudflared not found; set CLOUDFLARED=/path/to/cloudflared or install it" >&2
  exit 1
fi

exec "$BIN" tunnel --no-autoupdate --url "http://127.0.0.1:${PORT}" "$@"
