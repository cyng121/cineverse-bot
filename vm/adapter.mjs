#!/usr/bin/env node
/**
 * Node 22 adapter for the Cineverse Bot Cloudflare Worker.
 *
 * - Serves the Worker's HTTP routes on an internal port.
 * - In "polling" mode (default), long-polls Telegram so the bot works without
 *   a public HTTPS webhook URL. It deletes any existing Telegram webhook first.
 * - Runs the Worker's scheduled jobs in-process: every 5 min, every 6 hours and daily 04:15 UTC.
 * - Requires no npm dependencies beyond Node 22's built-in fetch/Web Crypto.
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';

const HOST = process.env.BOT_HOST || '127.0.0.1';
const PORT = Number(process.env.BOT_PORT || 27031);
const MODE = (process.env.BOT_MODE || 'polling').toLowerCase();
const WORKER_PATH = process.env.BOT_WORKER_PATH || '/root/cineverse-bot/dist/worker.js';
const OFFSET_FILE = process.env.BOT_OFFSET_FILE || '/root/cineverse-bot-node/poll-offset.json';
const MAX_BODY_BYTES = 1_048_576;

const env = { ...process.env };
const worker = (await import(pathToFileURL(WORKER_PATH).href)).default;

if (!worker || typeof worker.fetch !== 'function') {
  console.error('[bot] worker bundle has no fetch handler:', WORKER_PATH);
  process.exit(1);
}

const neededForJobs = [
  'SUPABASE_SERVICE_ROLE_KEY',
  'TELEGRAM_BOT_TOKEN',
  'TELEGRAM_WEBHOOK_SECRET',
  'SUPABASE_URL',
  'SITE_URL',
  'ADMIN_CHAT_IDS',
];
const missing = neededForJobs.filter((key) => !env[key]);
if (missing.length) {
  console.warn(`[bot] missing env vars: ${missing.join(', ')}`);
}

const ts = () => new Date().toISOString();
const log = (...args) => console.log(ts(), ...args);
const warn = (...args) => console.warn(ts(), ...args);
const fail = (...args) => console.error(ts(), ...args);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function safeEqualString(a, b) {
  const aa = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (aa.length !== bb.length || aa.length === 0) return false;
  return crypto.timingSafeEqual(aa, bb);
}

// Fallback while TMDB_READ_TOKEN is not configured: send the bot's direct TMDB
// API calls through the existing public Cloudflare proxy. Once TMDB_READ_TOKEN
// is set in the env file, calls go straight to api.themoviedb.org instead.
const TMDB_API_ORIGIN = 'https://api.themoviedb.org/3';
const TMDB_PROXY_BASE_URL = (env.TMDB_PROXY_API_BASE_URL || 'https://tmdb.cyngcreator1234.workers.dev/api').replace(/\/+$/, '');
const TMDB_VIA_PROXY = !env.TMDB_READ_TOKEN;
if (TMDB_VIA_PROXY) {
  const realFetch = globalThis.fetch.bind(globalThis);
  globalThis.fetch = async (input, init = {}) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.href : input?.url;
    if (typeof rawUrl === 'string' && rawUrl.startsWith(TMDB_API_ORIGIN)) {
      const headers = new Headers(init.headers || (input instanceof Request ? input.headers : undefined));
      headers.delete('authorization');
      const target = `${TMDB_PROXY_BASE_URL}${rawUrl.slice(TMDB_API_ORIGIN.length)}`;
      return realFetch(target, { ...init, headers });
    }
    return realFetch(input, init);
  };
  log(`[tmdb] TMDB_READ_TOKEN not set; bot TMDB calls use proxy ${TMDB_PROXY_BASE_URL}`);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(chunks.length ? Buffer.concat(chunks) : undefined));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const isGet = req.method === 'GET' || req.method === 'HEAD';
    const body = isGet ? undefined : await readBody(req);
    const forwardedProto = String(req.headers['x-forwarded-proto'] || 'http').split(',')[0].trim();
    const host = String(req.headers['x-forwarded-host'] || req.headers.host || `${HOST}:${PORT}`);
    const url = new URL(`${forwardedProto}://${host}${req.url || '/'}`);
    if (req.method === 'POST' && url.pathname === '/internal/notify') {
      const expected = env.BOT_INTERNAL_SECRET || '';
      const provided = String(req.headers['x-internal-secret'] || '');
      if (!expected || !safeEqualString(provided, expected)) {
        res.writeHead(401, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
        return;
      }
      let payload;
      try {
        payload = JSON.parse((body || Buffer.alloc(0)).toString('utf8'));
      } catch {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'invalid_json' }));
        return;
      }
      const text = typeof payload?.text === 'string' ? payload.text.trim() : '';
      if (!text || text.length > 4000) {
        res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'invalid_text' }));
        return;
      }
      const chatIds = String(env.ADMIN_CHAT_IDS || '')
        .split(/[,\s;]+/)
        .map((item) => item.trim())
        .filter(Boolean);
      if (!chatIds.length || !env.TELEGRAM_BOT_TOKEN) {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: 'bot_not_configured' }));
        return;
      }
      const buttons = [];
      if (Array.isArray(payload?.buttons)) {
        for (const item of payload.buttons.slice(0, 6)) {
          const label = typeof item?.text === 'string' ? item.text.trim().slice(0, 60) : '';
          const rawUrl = typeof item?.url === 'string' ? item.url.trim() : '';
          if (!label || !rawUrl || rawUrl.length > 2000) continue;
          try {
            const parsed = new URL(rawUrl);
            if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
          } catch {
            continue;
          }
          buttons.push({ text: label, url: rawUrl });
        }
      }
      const replyMarkup = buttons.length
        ? { inline_keyboard: buttons.map((button) => [{ text: button.text, url: button.url }]) }
        : undefined;
      let sent = 0;
      let lastError = '';
      for (const chatId of chatIds) {
        try {
          await telegram('sendMessage', {
            chat_id: chatId,
            text,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
          }, 15_000);
          sent += 1;
        } catch (error) {
          lastError = error?.message || String(error);
          fail('[notify] send failed:', lastError);
        }
      }
      res.writeHead(sent > 0 ? 200 : 502, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify(sent > 0 ? { ok: true, sent } : { ok: false, error: lastError || 'send_failed' }));
      return;
    }

    const headers = new Headers();
    for (const [key, value] of Object.entries(req.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, item);
      } else {
        headers.set(key, value);
      }
    }

    const request = new Request(url, {
      method: req.method,
      headers,
      body: body && body.length ? body : undefined,
    });
    const response = await worker.fetch(request, env);
    const responseHeaders = {};
    response.headers.forEach((value, key) => {
      responseHeaders[key] = value;
    });
    const payload = Buffer.from(await response.arrayBuffer());
    res.writeHead(response.status, responseHeaders);
    res.end(payload);
  } catch (error) {
    fail('[http] request failed:', error?.message || error);
    if (!res.headersSent) {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    }
    res.end('Internal Server Error');
  }
});

server.on('error', (error) => {
  fail('[http] server error:', error?.message || error);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  log(`[bot] HTTP listening on http://${HOST}:${PORT} (mode=${MODE})`);
});

// ---------- Telegram polling (no public HTTPS required) ----------

async function telegram(method, params = {}, timeoutMs = 15_000) {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(params),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok || !data?.ok) {
    const description = data?.description || `HTTP ${res.status}`;
    throw new Error(`Telegram ${method} failed: ${description}`);
  }
  return data;
}

let offset;
try {
  const saved = JSON.parse(fs.readFileSync(OFFSET_FILE, 'utf8'));
  if (Number.isInteger(saved.offset) && saved.offset >= 0) offset = saved.offset;
} catch {
  // First run (or unreadable state file): let Telegram return pending updates.
}

function saveOffset(value) {
  try {
    fs.mkdirSync(path.dirname(OFFSET_FILE), { recursive: true });
    const tmp = `${OFFSET_FILE}.tmp-${process.pid}`;
    fs.writeFileSync(tmp, JSON.stringify({ offset: value, updated_at: new Date().toISOString() }));
    fs.renameSync(tmp, OFFSET_FILE);
  } catch (error) {
    warn('[poll] could not save offset:', error?.message || error);
  }
}

async function dispatchTelegramUpdate(update) {
  const res = await worker.fetch(
    new Request('http://127.0.0.1/telegram', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-telegram-bot-api-secret-token': env.TELEGRAM_WEBHOOK_SECRET,
      },
      body: JSON.stringify(update),
    }),
    env,
  );
  if (!res.ok) {
    fail(`[poll] worker rejected update ${update?.update_id}: HTTP ${res.status} ${await res.text().catch(() => '')}`);
  }
}

let polling = false;
async function startPolling() {
  if (polling) return;
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_WEBHOOK_SECRET) {
    warn('[poll] not started: TELEGRAM_BOT_TOKEN / TELEGRAM_WEBHOOK_SECRET missing');
    return;
  }
  polling = true;

  for (let attempt = 0; ; attempt++) {
    try {
      const me = await telegram('getMe');
      log(`[poll] authenticated as @${me?.result?.username || 'unknown'}; taking over from webhook`);
      break;
    } catch (error) {
      if (attempt === 0) fail('[poll] Telegram getMe failed; will retry every 30s:', error?.message || error);
      await sleep(30_000);
    }
  }

  try {
    await telegram('deleteWebhook', { drop_pending_updates: false });
    log('[poll] Telegram webhook cleared; long polling enabled');
  } catch (error) {
    warn('[poll] deleteWebhook failed (will still try getUpdates):', error?.message || error);
  }

  let lastError = '';
  for (;;) {
    try {
      const params = { timeout: 25, allowed_updates: ['message', 'callback_query'] };
      if (offset !== undefined) params.offset = offset;
      const data = await telegram('getUpdates', params, 45_000);
      const updates = Array.isArray(data.result) ? data.result : [];
      for (const update of updates) {
        try {
          await dispatchTelegramUpdate(update);
        } catch (error) {
          fail(`[poll] update ${update?.update_id} failed:`, error?.message || error);
        }
        offset = Number(update.update_id) + 1;
        saveOffset(offset);
      }
      lastError = '';
    } catch (error) {
      const message = error?.message || String(error);
      if (message !== lastError) {
        fail('[poll] getUpdates failed:', message);
        lastError = message;
      }
      await sleep(5_000);
    }
  }
}

// ---------- Scheduled jobs (same crons as wrangler.toml) ----------

const cronBusy = new Set();
async function runCron(cron, { quiet = false } = {}) {
  if (cronBusy.has(cron)) {
    if (!quiet) warn(`[cron] ${cron} skipped: previous run still active`);
    return;
  }
  cronBusy.add(cron);
  const started = Date.now();
  const waiting = [];
  const ctx = { waitUntil: (promise) => waiting.push(Promise.resolve(promise)) };
  try {
    await worker.scheduled({ cron, scheduledTime: started }, env, ctx);
    const settled = await Promise.allSettled(waiting);
    for (const item of settled) {
      if (item.status === 'rejected') fail(`[cron ${cron}] job failed:`, item.reason?.stack || item.reason);
    }
    if (!quiet) log(`[cron] ${cron} finished in ${Date.now() - started}ms`);
  } catch (error) {
    fail(`[cron ${cron}] failed:`, error?.stack || error);
  } finally {
    cronBusy.delete(cron);
  }
}

function msUntilNextDailyUtc(hour, minute) {
  const now = new Date();
  const next = new Date(Date.UTC(
    now.getUTCFullYear(),
    now.getUTCMonth(),
    now.getUTCDate(),
    hour,
    minute,
    0,
    0,
  ));
  if (next.getTime() <= now.getTime()) next.setUTCDate(next.getUTCDate() + 1);
  return next.getTime() - now.getTime();
}

function startSchedules() {
  const timers = [
    setTimeout(() => runCron('*/5 * * * *'), 60_000),
    setInterval(() => runCron('*/5 * * * *'), 5 * 60_000),
    setInterval(() => runCron('0 */6 * * *'), 6 * 60 * 60_000),
    // Private owner /live panel: ensure it exists shortly after boot, then refresh every 5 seconds.
    setTimeout(() => runCron('live-status', { quiet: true }), 1_500),
    setInterval(() => runCron('live-status', { quiet: true }), 5_000),
  ];
  // Daily digest + cleanup at 04:15 UTC (matches wrangler.toml crons).
  timers.push(setTimeout(() => {
    runCron('15 4 * * *');
    const daily = setInterval(() => runCron('15 4 * * *'), 24 * 60 * 60_000);
    daily.unref();
  }, msUntilNextDailyUtc(4, 15)));
  for (const timer of timers) timer.unref();
  log('[cron] scheduled: */5 * * * * (health, comments, feedback, scheduled posts), 0 */6 * * * (releases), live-status every 5s (private /live panel), 15 4 * * * (digest + cleanup)');
}

if (MODE === 'off') {
  log('[bot] BOT_MODE=off: polling and scheduled jobs disabled');
} else if (missing.length) {
  warn('[bot] polling/scheduled jobs disabled until required env vars are configured');
} else {
  startSchedules();
  if (MODE !== 'webhook') startPolling();
}

function shutdown(signal) {
  log(`[bot] ${signal} received, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
