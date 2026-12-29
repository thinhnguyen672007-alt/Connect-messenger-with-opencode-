# P9 checklist: public URL + Meta dashboard go-live

Start with [the Vietnamese setup and pairing guide](ket-noi.md).

Goal: expose the server over public HTTPS, register the Meta webhook, subscribe
the Page, and verify one real Messenger message end to end.

## Tooling (automated, done)
- [x] `scripts/p9-preflight.ts` — checks env, local `/health` + `/ready`,
  public HTTPS `/health` + webhook verify handshake, Page token via Graph `/me`
  and Page subscription via `/me/subscribed_apps`; never prints secrets
- [x] `src/preflight.ts` + `src/preflight.test.ts` (injected fetch/redis, all
  pass/fail paths, no secret leakage)
- [x] `scripts/p9-tunnel.sh` — cloudflared quick tunnel to `PORT` (default 3000)
- [x] `docs/p9-checklist.md` (this file)
- [x] JSON trace by `mid` and `/ready` from Phase 8 are ready for live checks
- [x] Tunnel smoke-tested: public HTTPS `/health` 200, GET `/webhook` verify
  handshake returns challenge, wrong verify token returns 403

## Manual gates (done by you, not automated)
- [ ] Facebook Page + Meta Developer App with the Messenger product added
- [ ] App Settings → Basic: `APP_SECRET` copied to `.env`
- [ ] `VERIFY_TOKEN` chosen (long random string) and set in `.env`
- [ ] Page Access Token with `pages_messaging` (plus `pages_manage_metadata`
  to read/subscribe apps) set as `PAGE_ACCESS_TOKEN` in `.env`
- [ ] `META_APP_ID`, `PAGE_ID` and `OPENCODE_SERVER_PASSWORD` set. Run `npm run opencode -- /path/to/separate/repo` for OpenCode 1.x.
- [ ] Optional `REDIS_URL` (BullMQ) or leave unset for the poll sender
- [ ] Server running locally: `npm run dev`; `/health` and `/ready` return 200
- [ ] Tunnel running: `scripts/p9-tunnel.sh` (or
  `cloudflared tunnel --no-autoupdate --url http://127.0.0.1:3000`); copy the
  `https://<random>.trycloudflare.com` URL
- [ ] Meta dashboard → Messenger → Settings → Webhooks: callback URL
  `https://<tunnel>/webhook`, verify token `VERIFY_TOKEN`, click Verify and save
- [ ] Subscribe webhook fields: `messages`
- [ ] Connect the Page and subscribe the app to the Page in the dashboard.
- [ ] Send `/pair <PAIRING_CODE>`, copy the logged ownerPsid into `OWNER_PSID`, clear `PAIRING_CODE` and restart the bot.
- [ ] `npx tsx scripts/p9-preflight.ts --url https://<tunnel>` → `preflight ok`

## Live checkpoint (manual)
- [ ] Send `/code <task>` to the Page from the paired account
- [ ] Logs show one `mid` trace: `webhook accepted` → `worker processed` →
  `opencode reply` → `outbox sent` (or `outbox send failed` with the reason)
- [ ] Reply appears in Messenger
- [ ] `/ready` stays 200 and the webhook summary shows `enqueued: 1`

## Troubleshooting

| Symptom | Check |
|---|---|
| Meta Verify fails / 403 | Dashboard verify token equals `VERIFY_TOKEN`; callback URL ends in `/webhook`; server + tunnel are running |
| Verify fails right after starting tunnel | Quick-tunnel DNS can take ~10s to propagate; wait and retry, and rerun preflight |
| Meta POST gets 403 | `APP_SECRET` matches App Settings → Basic; signature is computed over the raw body; tunnel is not rewriting it |
| Dashboard delivers no events | App webhook subscribed to `messages`; Page subscribed to the app (`/me/subscribed_apps`); sender account has a role on the app/Page; app mode allows it |
| `webhook accepted` but no reply | `PAGE_ACCESS_TOKEN` missing/expired (Graph 190 halts the sender: fix token and restart); OpenCode unreachable or stub mode; `outbox.status='failed'` reason; 24h response window; `tsx scripts/dlq.ts list` |
| Duplicate reply | Expected at-least-once after a crash between Graph 200 and SQLite update (Phase 7 drills); `mid` dedupe stops repeated webhook events |
| Tunnel URL changed | Quick tunnels get a new hostname on restart — update the Meta callback URL; use a named tunnel/custom domain for a stable URL |
| `/ready` 503 | SQLite check failed or Redis configured but unreachable; fix dependency or unset `REDIS_URL` and restart (poll mode) |

## Security notes
- The tunnel exposes `/health`, `/ready` and `/webhook` to the internet.
  `POST /webhook` is protected by HMAC-SHA256 (`APP_SECRET`); `GET /webhook`
  requires `VERIFY_TOKEN`.
- Keep `APP_SECRET`, `VERIFY_TOKEN`, `PAGE_ACCESS_TOKEN` only in `.env` (never
  committed); rotate them if they appear in logs (Phase 8 redaction is a
  safety net, not a reason to log secrets).
- A quick tunnel is for development only; App Review and a stable HTTPS origin
  are needed before serving arbitrary users. Phase 10 (optional) puts APISIX in
  front for reverse proxy, rate limiting and request IDs.
