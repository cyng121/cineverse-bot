# Cineverse Bot v2.2 ? VM variant (backup)

This branch is the source and built bundle running on the Altare VM, deployed from
upstream v2.2 (`874965a`) with the VM-specific changes below. No secrets are stored here.

## Runtime differences from upstream v2.2
- **AI chat removed from the runtime.** `/chat`, `/reset`, normal-message AI replies and
  the AI imports were removed from `src/index.ts` and `src/commands.ts`; the built
  `dist/worker.js` contains no AI code. `AI_PROVIDER=off` is also set on the VM.
  Do **not** run `sql/003_ai_chat.sql`; the unused `src/ai.ts` / `src/jobs/aiChat.ts` files
  remain only for upstream unit tests and are not bundled.
- **Long photo captions fixed.** Poster replies longer than 1000 characters send a short
  caption plus the full details as a follow-up message instead of truncating.
- **Telegram menu:** 51 non-AI commands.

## VM adapter (`vm/adapter.mjs`)
- Node 22 long polling on `127.0.0.1:27031` (no public HTTPS webhook required).
- `getUpdates` uses `allowed_updates: ['message', 'callback_query']` for feedback buttons.
- In-process crons: `*/5 * * * *`, `0 */6 * * *`, and daily `15 4 * * *` UTC
  (digest + cleanup).
- Requires `TELEGRAM_BOT_TOKEN`, `TELEGRAM_WEBHOOK_SECRET`, `SUPABASE_SERVICE_ROLE_KEY`,
  `TMDB_READ_TOKEN`, `SUPABASE_URL`, `SITE_URL`, `ADMIN_CHAT_IDS`.

## Database
- Run `sql/002_advanced.sql` in Supabase SQL Editor (mutes, review queue, scheduled
  posts, uptime history, dedupe). The bot works without it, but those commands need it.
- Skip `sql/003_ai_chat.sql` (AI is disabled).

## Scripts in `vm/`
Copies of the helper scripts used on the VM (`chmod 600` for env files, root-only).
`vm/cineverse-bot-update.sh` is kept as-is for VM history.
