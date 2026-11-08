# Cineverse Bot

A separate Cloudflare Worker that looks after your Cineverse site and talks to you on Telegram.
It connects to the same Supabase project as your site. Your site code is not part of this repo.

## What it does

| Job | How often | What you get |
|---|---|---|
| Site health | every 5 min | Telegram alert if the website, Supabase or TMDB goes down, and when it is back |
| Comment moderation | every 5 min | Removes comments with bad language, non-allowed links or spam, gives the user a strike, tells you |
| New releases | every 6 hours | Adds "New movie / New show / Coming soon" items to the site's notification bell |
| Announcements | when you ask | `/announce` and `/update` publish to the bell |
| Admin | when you ask | Stats, user lookup, ban/unban, delete comments, delete notifications |

Only the Telegram chat ids you list can give it commands. Everyone else is refused.

## Setup (about 20 minutes)

### 1. Create the Telegram bot
1. In Telegram, open **@BotFather**, send `/newbot`, pick a name and a username.
2. Copy the **token** it gives you. Keep it private.

### 2. Supabase
1. Supabase dashboard, **SQL Editor, New query**. Paste all of `sql/001_bot_and_notifications.sql` and press **Run**. It only adds new tables.
2. Go to **Project Settings, API Keys** and copy the **service_role** (secret) key. This key can do anything in your database. It goes only into Cloudflare secrets, never into the site, never into GitHub.

### 3. TMDB
Use your TMDB **API Read Access Token** (TMDB account, Settings, API).

### 4. GitHub
Create a new **private** repo, for example `cineverse-bot`, and upload everything from this folder (not `node_modules`).

### 5. Cloudflare
1. **Workers & Pages, Create, Import a repository**, choose `cineverse-bot`. Keep the defaults (deploy command `npx wrangler deploy`).
2. Open the worker, **Settings, Variables and Secrets**. Add these as **Secret**:
   - `SUPABASE_SERVICE_ROLE_KEY`: from step 2
   - `TELEGRAM_BOT_TOKEN`: from step 1
   - `TELEGRAM_WEBHOOK_SECRET`: invent a long random string
   - `SETUP_KEY`: invent another long random string
   - `TMDB_READ_TOKEN`: from step 3
3. Check the plain variables in `wrangler.toml` (`SUPABASE_URL`, `SITE_URL`) are right.
4. Open `https://YOUR-WORKER.workers.dev/setup?key=YOUR_SETUP_KEY`. You should see `"ok":true` twice. This connects Telegram to the bot.

### 6. Make yourself admin
1. In Telegram, send any message to your bot. It replies with your **chat id**.
2. In Cloudflare, add the plain variable `ADMIN_CHAT_IDS` with that number (several ids: comma separated), save and deploy.
   (If you deploy from GitHub, set it in the dashboard, or put it in `wrangler.toml` and commit.)
3. Send `/help`. Then `/status`.

### 7. Check the site side
Upload the new site version (separate zip) so the bell and `/notifications` page exist. Send `/announce Hello | Testing the bell`. It should appear in the bell within a moment.

## Commands
`/status` `/stats` `/health` `/announce Title | Message | /link` `/update Title | Message | /link`
`/notifications` `/delnotif id` `/releases` `/comments` `/delcomment id`
`/user email-or-username-or-id` `/ban user_id reason` `/unban user_id` `/banned` `/strikes`

## Honest limits
- Comment removal is **after the fact**, up to 5 minutes after posting (the schedule). It is not instant blocking.
- Your comments table currently lets anyone insert, edit and delete (its policies are open). The bot cleans up, but it does not close that hole. Tell me if you want that tightened; it touches the comments code, so I left it alone.
- A ban works on the user id the comment is sent with. Guests and people who make new accounts can come back. Three strikes only alerts you. Banning is always your decision.
- Health checks run from Cloudflare, so they show if the services are up, not whether a visitor's ISP blocks Supabase.
- This was tested with simulated Supabase, TMDB and Telegram. It has not run against your live accounts yet, so check Step 7 and tell me what you see.

## Files
`src/index.ts` entry, `src/commands.ts` Telegram commands, `src/jobs/*` the three scheduled jobs,
`src/moderation.ts` word and link rules, `sql/` database setup, `dist/worker.js` a ready bundle
(you can paste it into a worker in the dashboard instead, then add the two cron triggers `*/5 * * * *` and `0 */6 * * *` by hand).
