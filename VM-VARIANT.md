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

## AnixTV fallback media + Telegram profile notifications

Added on the VM to keep Supabase as the primary profile media store while providing an AnixTV fallback:

- **Media service** (`vm/media-service/`): standalone Node 22 service on `127.0.0.1:27034`, fronted by the gateway under `https://anixtv.buzz`.
  - `POST /api/media/upload?type=avatar|banner` (Supabase Bearer JWT, user id derived from verified token)
  - `DELETE /api/media?type=avatar|banner`
  - `GET/HEAD /media/<userId>/<slot>.<ext>` (Range/206, `Accept-Ranges`, `nosniff`, public 1-day cache)
  - `GET /health`
  - `POST /api/webhooks/anixtv-events` (`X-Webhook-Secret`, Supabase profiles webhook -> bot)
  - Limits: 10 MB images/GIF/WebP/AVIF, 25 MB videos, 1 GiB total media quota, 5 GiB free-disk guard, HTTP 507 when full.
  - Allowed: JPG/PNG/WebP/GIF/AVIF/MP4/WebM/MOV/OGG (magic-byte checked, extension must match). SVG/HTML/scripts/unknown rejected.
  - Per-user rate limits; files under `/data/anixtv-media/<userId>/`, one active file per slot.
- **Gateway** (`vm/cineverse-gateway-server.mjs`): routes `/health`, `/media/*`, `/api/media*` and `/api/webhooks/anixtv-events` to the media service; existing routes unchanged.
- **Bot adapter** (`vm/adapter.mjs`): loopback-only `POST /internal/notify` protected by `BOT_INTERNAL_SECRET`; sends Telegram messages to `ADMIN_CHAT_IDS` using the existing bot, with clickable media links/buttons.
- **Profile webhook**: Supabase Database Webhook on `public.profiles` (INSERT + UPDATE) -> `https://anixtv.buzz/api/webhooks/anixtv-events`. Notifies on avatar/banner changes and on name/username changes (email hidden unless `INCLUDE_EMAIL=true`), with 10-minute duplicate suppression.
- **Frontend** (`cyng121/cineverse` main): profile media upload falls back to the VM only when Supabase Storage fails; fallback files are deleted when resetting or switching back to Supabase.
- **Config**: copy `vm/cineverse-media.env.example` to `/root/cineverse-media.env` (`chmod 600`) and add `BOT_INTERNAL_SECRET` to `/root/cineverse-bot.env` (`chmod 600`). No secrets are committed.

## Private poster release alerts

- The six-hour release check and admin `/releases` send individual Telegram photo
  messages with a poster, escaped title, rating, date, short synopsis and an
  **Open on AnixTV** URL button. If Telegram cannot load a poster, its caption
  and button are sent with a labelled **View poster** link.
- Dedicated TMDB discovery queries cover Japanese animation movies and series,
  including upcoming titles. `MIN_ANIME_POPULARITY` defaults to `0` and
  `MAX_ANIME_RELEASES_PER_RUN` defaults to `3` per movie/TV list.
- These are TMDB release/discovery alerts, not guarantees of streaming availability
  or new-episode alerts. Date windows and popularity/rating limits still apply.
- Only `ADMIN_CHAT_IDS` receive alerts. Existing `site_notifications.dedupe_key`
  prevents repeated events; overlapping discovery lists produce one card per
  title per run. Failed recipients are retained in `bot_state` under
  `release_photo_outbox_v1` for retry, for up to 14 days.
- No additional SQL is required. `AI_PROVIDER=off` and `AI_PUBLIC=false` remain
  the VM runtime settings.
- The legacy VM updater applies `/root/cineverse-bot-poster-alerts.patch` after
  its existing VM patch. That deployment patch contains the source/test changes
  from the poster-alert commit, so the next upstream rebuild retains them.
