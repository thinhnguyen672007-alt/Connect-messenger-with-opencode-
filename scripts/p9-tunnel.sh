#!/usr/bin/env bash
set -euo pipefail

PORT="${PORT:-3000}"
BIN="${CLOUDFLARED:-cloudflared}"

if ! command -v "$BIN" >/dev/null 2>&1 && [ ! -x "$BIN" ]; then
  echo "cloudflared not found; set CLOUDFLARED=/path/to/cloudflared or install it" >&2
  exit 1
fi

exec "$BIN" tunnel --no-autoupdate --url "http://127.0.0.1:${PORT}" "$@"
