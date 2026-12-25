#!/usr/bin/env node
/**
 * AnixTV fallback media service (internal only, 127.0.0.1:27034).
 *
 * - POST   /api/media/upload?type=avatar|banner   (Supabase Bearer JWT)
 * - DELETE /api/media?type=avatar|banner          (Supabase Bearer JWT)
 * - GET/HEAD /media/<userId>/<slot>.<ext>         (public files, Range support)
 * - POST   /api/webhooks/anixtv-events            (X-Webhook-Secret, Supabase DB webhook)
 * - GET    /health
 *
 * Supabase stays the primary store. This VM only receives a file when the
 * frontend's Supabase Storage upload fails. User IDs come only from the
 * verified Supabase access token.
 */
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import Busboy from 'busboy';
import { fileTypeFromFile } from 'file-type';

const env = process.env;
const numEnv = (name, fallback) => {
  const n = Number(env[name]);
  return Number.isFinite(n) && n > 0 ? n : fallback;
};

const HOST = env.MEDIA_HOST || '127.0.0.1';
const PORT = Number(env.MEDIA_PORT || 27034);
const MEDIA_ROOT = path.resolve(env.MEDIA_ROOT || '/data/anixtv-media');
const PUBLIC_BASE = (env.MEDIA_PUBLIC_BASE || 'https://anixtv.buzz/media').replace(/\/+$/, '');
const ALLOWED_ORIGINS = new Set(
  String(env.MEDIA_ALLOWED_ORIGINS || 'https://anixtv.buzz')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
);

const MAX_IMAGE_BYTES = numEnv('MEDIA_MAX_IMAGE_BYTES', 10 * 1024 * 1024);
const MAX_VIDEO_BYTES = numEnv('MEDIA_MAX_VIDEO_BYTES', 25 * 1024 * 1024);
const MIN_FREE_BYTES = numEnv('MEDIA_MIN_FREE_BYTES', 5 * 1024 * 1024 * 1024);
const TOTAL_QUOTA_BYTES = numEnv('MEDIA_TOTAL_QUOTA_BYTES', 1024 * 1024 * 1024);
const LOG_FILE = env.MEDIA_LOG_FILE || '/tmp/cineverse-media.log';
const LOG_MAX_BYTES = 10 * 1024 * 1024;

const SUPABASE_URL = (env.SUPABASE_URL || 'https://hreiomdmiqqazuxlvyep.supabase.co').replace(/\/+$/, '');
const SUPABASE_ANON_KEY = env.SUPABASE_ANON_KEY || '';
const WEBHOOK_SHARED_SECRET = env.WEBHOOK_SHARED_SECRET || '';
const BOT_NOTIFY_URL = env.BOT_NOTIFY_URL || 'http://127.0.0.1:27031/internal/notify';
const BOT_INTERNAL_SECRET = env.BOT_INTERNAL_SECRET || '';
const INCLUDE_EMAIL = String(env.INCLUDE_EMAIL || '').toLowerCase() === 'true';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SLOT_RE = /^(avatar|banner)\.(jpg|png|webp|gif|avif|mp4|webm|mov|ogg)$/;

// Canonical types: stored extension and served MIME come from the sniffed bytes.
const CANON = {
  jpg: { ext: 'jpg', mime: 'image/jpeg', category: 'image' },
  png: { ext: 'png', mime: 'image/png', category: 'image' },
  webp: { ext: 'webp', mime: 'image/webp', category: 'image' },
  gif: { ext: 'gif', mime: 'image/gif', category: 'image' },
  avif: { ext: 'avif', mime: 'image/avif', category: 'image' },
  mp4: { ext: 'mp4', mime: 'video/mp4', category: 'video' },
  webm: { ext: 'webm', mime: 'video/webm', category: 'video' },
  mov: { ext: 'mov', mime: 'video/quicktime', category: 'video' },
  ogg: { ext: 'ogg', mime: 'video/ogg', category: 'video' },
};
const MIME_BY_EXT = Object.fromEntries(Object.values(CANON).map((c) => [c.ext, c.mime]));

// ---------- rotating file logger (no secrets, no auth headers) ----------
function rotateLogIfNeeded() {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size < LOG_MAX_BYTES) return;
    try { fs.unlinkSync(`${LOG_FILE}.2`); } catch {}
    try { fs.renameSync(`${LOG_FILE}.1`, `${LOG_FILE}.2`); } catch {}
    fs.renameSync(LOG_FILE, `${LOG_FILE}.1`);
  } catch {}
}
function logLine(level, message) {
  const line = `${new Date().toISOString()} [media] ${level} ${message}\n`;
  try {
    rotateLogIfNeeded();
    fs.appendFileSync(LOG_FILE, line, { mode: 0o600 });
  } catch {}
  if (level === 'error') console.error(line.trimEnd());
}
const logInfo = (m) => logLine('info', m);
const logWarn = (m) => logLine('warn', m);
const logError = (m) => logLine('error', m);

// ---------- helpers ----------
function apiError(status, code, extra = {}) {
  const err = new Error(code);
  err.status = status;
  err.code = code;
  err.extra = extra;
  return err;
}

function appendVary(headers, value) {
  const existing = headers.vary || headers.Vary;
  if (!existing) headers.vary = value;
  else if (!String(existing).toLowerCase().split(/,\s*/).includes(value.toLowerCase())) headers.vary = `${existing}, ${value}`;
}

function addCorsHeaders(req, headers) {
  const origin = req.headers.origin;
  if (origin && ALLOWED_ORIGINS.has(origin)) {
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-credentials'] = 'true';
    appendVary(headers, 'Origin');
  }
}

function sendJson(req, res, status, payload, extraHeaders = {}) {
  const body = JSON.stringify(payload);
  const headers = {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extraHeaders,
  };
  addCorsHeaders(req, headers);
  res.writeHead(status, headers);
  res.end(req.method === 'HEAD' ? undefined : body);
}

function drainRequest(req) {
  try { req.resume(); } catch {}
}

function getClientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim();
  return forwarded || req.socket?.remoteAddress || 'unknown';
}

function safeEqualString(a, b) {
  const aa = Buffer.from(String(a || ''), 'utf8');
  const bb = Buffer.from(String(b || ''), 'utf8');
  if (aa.length !== bb.length || aa.length === 0) return false;
  return crypto.timingSafeEqual(aa, bb);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;');
}

// ---------- storage guards ----------
function getFreeBytes() {
  const st = fs.statfsSync(MEDIA_ROOT);
  return Number(st.bavail) * Number(st.bsize);
}

async function getTotalBytes(dir = MEDIA_ROOT) {
  let total = 0;
  let entries;
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch (err) {
    if (err?.code === 'ENOENT') return 0;
    throw err;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) total += await getTotalBytes(full);
    else if (entry.isFile()) {
      try { total += (await fsp.stat(full)).size; } catch {}
    }
  }
  return total;
}

function storageGuardError() {
  if (getFreeBytes() < MIN_FREE_BYTES) return apiError(507, 'insufficient_storage', { reason: 'disk_low' });
  return null;
}

async function quotaGuardError() {
  const total = await getTotalBytes();
  if (total >= TOTAL_QUOTA_BYTES) return apiError(507, 'insufficient_storage', { reason: 'quota_full' });
  return null;
}

// ---------- rate limiting (in-memory) ----------
const rateBuckets = new Map();
function hitRateLimit(key, maxPerMinute) {
  const now = Date.now();
  const windowStart = now - 60_000;
  const arr = (rateBuckets.get(key) || []).filter((t) => t > windowStart);
  if (arr.length >= maxPerMinute) {
    rateBuckets.set(key, arr);
    return Math.max(1, Math.ceil((arr[0] + 60_000 - now) / 1000));
  }
  arr.push(now);
  rateBuckets.set(key, arr);
  return 0;
}
setInterval(() => {
  const now = Date.now();
  for (const [key, arr] of rateBuckets) {
    const fresh = arr.filter((t) => t > now - 60_000);
    if (fresh.length) rateBuckets.set(key, fresh);
    else rateBuckets.delete(key);
  }
}, 5 * 60_000).unref();

// ---------- Supabase JWT verification ----------
const authCache = new Map();
async function verifySupabaseToken(token) {
  if (!token || token.length > 8192) return null;
  const hash = crypto.createHash('sha256').update(token).digest('hex');
  const cached = authCache.get(hash);
  if (cached && cached.expires > Date.now()) return cached.userId;

  try {
    const res = await fetch(`${SUPABASE_URL}/auth/v1/user`, {
      headers: {
        apikey: SUPABASE_ANON_KEY,
        authorization: `Bearer ${token}`,
      },
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return null;
    const user = await res.json().catch(() => null);
    if (!user?.id || !UUID_RE.test(String(user.id))) return null;
    const now = Date.now();
    if (authCache.size > 2000) {
      for (const [k, v] of authCache) if (v.expires <= now) authCache.delete(k);
      if (authCache.size > 2000) authCache.clear();
    }
    authCache.set(hash, { userId: user.id, expires: now + 60_000 });
    return user.id;
  } catch {
    return null;
  }
}

async function authenticate(req, res) {
  const match = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
  if (!match) {
    drainRequest(req);
    sendJson(req, res, 401, { error: 'unauthorized', message: 'Missing Bearer token' });
    return null;
  }
  const userId = await verifySupabaseToken(match[1].trim());
  if (!userId) {
    drainRequest(req);
    sendJson(req, res, 401, { error: 'unauthorized', message: 'Invalid or expired Supabase token' });
    return null;
  }
  return userId;
}

// ---------- multipart receive (streaming to temp file) ----------
function checkDiskGuardForStream() {
  try {
    if (getFreeBytes() < MIN_FREE_BYTES) return apiError(507, 'insufficient_storage', { reason: 'disk_low' });
  } catch {
    return apiError(507, 'insufficient_storage', { reason: 'disk_check_failed' });
  }
  return null;
}

function receiveMultipart(req, userDir) {
  return new Promise((resolve, reject) => {
    let bb;
    try {
      bb = Busboy({
        headers: req.headers,
        limits: {
          files: 1,
          fileSize: MAX_VIDEO_BYTES,
          fields: 10,
          parts: 12,
        },
      });
    } catch {
      reject(apiError(400, 'invalid_multipart'));
      return;
    }

    let settled = false;
    let fileCount = 0;
    let originalExt = null;
    let tmpPath = null;
    let bytes = 0;
    let writePromise = Promise.resolve();
    let writeError = null;
    let earlyError = null;
    let tooLarge = false;

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      if (err) {
        if (tmpPath) err.tmpPath = tmpPath;
        reject(err);
      } else {
        resolve(value);
      }
    };

    bb.on('file', (field, file, info) => {
      fileCount += 1;
      if (field !== 'file' || fileCount > 1) {
        if (!earlyError) earlyError = apiError(400, field !== 'file' ? 'file_field_required' : 'too_many_files');
        file.resume();
        return;
      }

      const rawExt = path.extname(info.filename || '').slice(1).toLowerCase();
      const declaredMime = String(info.mimeType || '').toLowerCase();
      if (rawExt === 'svg' || declaredMime === 'image/svg+xml') {
        earlyError = apiError(415, 'svg_not_allowed');
        file.resume();
        return;
      }
      const ext = rawExt === 'jpeg' ? 'jpg' : rawExt;
      if (!ext || !CANON[ext]) {
        earlyError = apiError(415, 'unsupported_file_type');
        file.resume();
        return;
      }
      originalExt = ext;
      tmpPath = path.join(userDir, `.upload-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.tmp`);
      const ws = fs.createWriteStream(tmpPath, { flags: 'wx', mode: 0o600 });

      let localBytes = 0;
      let lastGuardBytes = 0;
      file.on('data', (chunk) => {
        localBytes += chunk.length;
        bytes = bytes > localBytes ? bytes : localBytes;
        if (!earlyError && localBytes - lastGuardBytes >= 4 * 1024 * 1024) {
          lastGuardBytes = localBytes;
          const guard = checkDiskGuardForStream();
          if (guard) {
            earlyError = guard;
            file.unpipe(ws);
            file.resume();
            ws.destroy(new Error('disk_guard'));
          }
        }
      });
      file.on('limit', () => { tooLarge = true; });

      writePromise = new Promise((resW, rejW) => {
        let doneW = false;
        const ok = () => { if (!doneW) { doneW = true; resW(); } };
        const bad = (e) => { if (!doneW) { doneW = true; rejW(e); } };
        ws.on('finish', ok);
        ws.on('error', bad);
        ws.on('close', () => { if (!ws.writableFinished) bad(new Error('write_closed')); });
        file.on('error', bad);
      }).catch((err) => { writeError = err; });

      file.pipe(ws);
    });

    bb.on('filesLimit', () => {
      if (!earlyError) earlyError = apiError(400, 'too_many_files');
    });
    bb.on('partsLimit', () => {
      if (!earlyError) earlyError = apiError(400, 'too_many_parts');
    });
    bb.on('error', () => finish(apiError(400, 'invalid_multipart')));
    req.on('aborted', () => finish(apiError(400, 'upload_aborted')));
    req.on('error', () => finish(apiError(400, 'upload_error')));

    bb.on('close', async () => {
      try {
        await writePromise;
        if (settled) return;
        if (earlyError) return finish(earlyError);
        if (writeError) return finish(apiError(400, 'upload_write_failed'));
        if (tooLarge) return finish(apiError(413, 'file_too_large'));
        if (!tmpPath || !originalExt || fileCount !== 1) return finish(apiError(400, 'file_required'));
        if (bytes <= 0) return finish(apiError(400, 'empty_file'));
        finish(null, { tmpPath, originalExt, bytes });
      } catch {
        finish(apiError(400, 'upload_failed'));
      }
    });

    req.pipe(bb);
  });
}

// ---------- per-user/slot serialization ----------
const slotQueues = new Map();
function withSlotLock(key, task) {
  const prev = slotQueues.get(key) || Promise.resolve();
  const run = prev.catch(() => {}).then(task);
  const done = run.catch(() => {});
  slotQueues.set(key, done);
  done.finally(() => {
    if (slotQueues.get(key) === done) slotQueues.delete(key);
  });
  return run;
}

// ---------- file sniffing ----------
function canonicalFromDetected(detected) {
  if (!detected) return null;
  const mime = String(detected.mime || '').toLowerCase();
  const ext = String(detected.ext || '').toLowerCase();
  if (mime === 'image/jpeg' || ext === 'jpg' || ext === 'jpeg') return CANON.jpg;
  if (mime === 'image/png' || ext === 'png') return CANON.png;
  if (mime === 'image/webp' || ext === 'webp') return CANON.webp;
  if (mime === 'image/gif' || ext === 'gif') return CANON.gif;
  if (mime === 'image/avif' || ext === 'avif') return CANON.avif;
  if (mime === 'video/mp4' || ext === 'mp4') return CANON.mp4;
  if (mime === 'video/webm' || ext === 'webm') return CANON.webm;
  if (mime === 'video/quicktime' || ext === 'mov') return CANON.mov;
  if (mime === 'video/ogg' || mime === 'application/ogg' || mime === 'audio/ogg' || ext === 'ogv' || ext === 'ogg') return CANON.ogg;
  return null;
}

async function sniffUploadedFile(tmpPath, originalExt, bytes) {
  const fh = await fsp.open(tmpPath, 'r');
  let head;
  try {
    const buf = Buffer.alloc(64);
    const { bytesRead } = await fh.read(buf, 0, 64, 0);
    head = buf.subarray(0, bytesRead);
  } finally {
    await fh.close();
  }

  const isOgg = head.length >= 4 && head.subarray(0, 4).toString('ascii') === 'OggS';
  let canon = null;
  if (isOgg) {
    canon = CANON.ogg;
  } else {
    const detected = await fileTypeFromFile(tmpPath).catch(() => null);
    canon = canonicalFromDetected(detected);
  }

  if (!canon) {
    const textHead = head.toString('utf8', 0, Math.min(head.length, 256)).trimStart().toLowerCase();
    if (textHead.startsWith('<svg') || (textHead.startsWith('<?xml') && textHead.includes('<svg'))) {
      throw apiError(415, 'svg_not_allowed');
    }
    throw apiError(415, 'unsupported_file_type');
  }
  if (canon.ext !== originalExt) throw apiError(415, 'extension_mismatch');
  if (canon.category === 'image' && bytes > MAX_IMAGE_BYTES) throw apiError(413, 'image_too_large');
  if (bytes > MAX_VIDEO_BYTES) throw apiError(413, 'file_too_large');
  return canon;
}

// ---------- upload handler ----------
async function handleUpload(req, res, url) {
  if (req.method !== 'POST') {
    return sendJson(req, res, 405, { error: 'method_not_allowed' }, { allow: 'POST, OPTIONS' });
  }
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    drainRequest(req);
    return sendJson(req, res, 403, { error: 'origin_not_allowed' });
  }

  const type = String(url.searchParams.get('type') || '').toLowerCase();
  if (type !== 'avatar' && type !== 'banner') {
    drainRequest(req);
    return sendJson(req, res, 400, { error: 'invalid_type', message: 'type must be avatar or banner' });
  }

  const userId = await authenticate(req, res);
  if (!userId) return;

  const retryUser = hitRateLimit(`upload:user:${userId}`, 10);
  if (retryUser) {
    drainRequest(req);
    return sendJson(req, res, 429, { error: 'rate_limited', message: 'Too many uploads. Please wait a moment.' }, { 'retry-after': String(retryUser) });
  }
  const retryIp = hitRateLimit(`upload:ip:${getClientIp(req)}`, 20);
  if (retryIp) {
    drainRequest(req);
    return sendJson(req, res, 429, { error: 'rate_limited', message: 'Too many uploads from this network. Please wait a moment.' }, { 'retry-after': String(retryIp) });
  }

  const declaredLength = Number(req.headers['content-length'] || 0);
  if (Number.isFinite(declaredLength) && declaredLength > MAX_VIDEO_BYTES + 1024 * 1024) {
    drainRequest(req);
    return sendJson(req, res, 413, { error: 'file_too_large', message: 'File is too large for fallback storage.' });
  }

  const preDisk = storageGuardError();
  if (preDisk) {
    drainRequest(req);
    sendJson(req, res, 507, { error: preDisk.code, message: 'Fallback media storage is full. Please try again later.' });
    logWarn(`upload rejected user=${userId} type=${type} reason=${preDisk.extra?.reason || 'disk_low'}`);
    return;
  }
  const preQuota = await quotaGuardError();
  if (preQuota) {
    drainRequest(req);
    sendJson(req, res, 507, { error: preQuota.code, message: 'Fallback media storage is full. Please try again later.' });
    logWarn(`upload rejected user=${userId} type=${type} reason=${preQuota.extra?.reason || 'quota_full'}`);
    return;
  }

  const userDir = path.join(MEDIA_ROOT, userId);
  let received = null;
  try {
    await fsp.mkdir(userDir, { recursive: true, mode: 0o700 });
    await fsp.chmod(userDir, 0o700).catch(() => {});

    received = await receiveMultipart(req, userDir);
    const canon = await sniffUploadedFile(received.tmpPath, received.originalExt, received.bytes);

    const result = await withSlotLock(`${userId}:${type}`, async () => {
      const diskErr = storageGuardError();
      if (diskErr) throw diskErr;

      const entries = await fsp.readdir(userDir, { withFileTypes: true }).catch(() => []);
      const existingSlot = entries.filter((e) => e.isFile() && e.name.startsWith(`${type}.`));
      let existingSlotBytes = 0;
      for (const entry of existingSlot) {
        try { existingSlotBytes += (await fsp.stat(path.join(userDir, entry.name))).size; } catch {}
      }
      const totalWithTemp = await getTotalBytes();
      const finalTotal = totalWithTemp - existingSlotBytes;
      if (finalTotal > TOTAL_QUOTA_BYTES) {
        throw apiError(507, 'insufficient_storage', { reason: 'quota_full' });
      }

      const finalName = `${type}.${canon.ext}`;
      const finalPath = path.join(userDir, finalName);
      await fsp.rename(received.tmpPath, finalPath);
      received.tmpPath = null;

      for (const entry of existingSlot) {
        if (entry.name === finalName) continue;
        await fsp.unlink(path.join(userDir, entry.name)).catch(() => {});
      }
      const stamp = Date.now();
      return { url: `${PUBLIC_BASE}/${userId}/${finalName}?v=${stamp}`, ext: canon.ext };
    });

    logInfo(`upload ok user=${userId} type=${type} ext=${result.ext} bytes=${received.bytes}`);
    sendJson(req, res, 200, { url: result.url }, { 'cache-control': 'no-store' });
  } catch (err) {
    if (received?.tmpPath) await fsp.unlink(received.tmpPath).catch(() => {});
    if (err?.tmpPath) await fsp.unlink(err.tmpPath).catch(() => {});
    if (err?.status) {
      const message = err.status === 507
        ? 'Fallback media storage is full. Please try again later.'
        : err.status === 413
          ? 'File is too large for fallback storage.'
          : err.status === 415
            ? 'Unsupported file type for fallback storage.'
            : 'Upload rejected.';
      sendJson(req, res, err.status, { error: err.code, message });
      logWarn(`upload rejected user=${userId} type=${type} code=${err.code}${err.extra?.reason ? ` reason=${err.extra.reason}` : ''}`);
      return;
    }
    logError(`upload failed user=${userId} type=${type} error=${err?.message || err}`);
    sendJson(req, res, 500, { error: 'upload_failed', message: 'Fallback upload failed.' });
  }
}

// ---------- delete handler ----------
async function handleDelete(req, res, url) {
  if (req.method !== 'DELETE') {
    return sendJson(req, res, 405, { error: 'method_not_allowed' }, { allow: 'DELETE, OPTIONS' });
  }
  const origin = req.headers.origin;
  if (origin && !ALLOWED_ORIGINS.has(origin)) {
    return sendJson(req, res, 403, { error: 'origin_not_allowed' });
  }
  const type = String(url.searchParams.get('type') || '').toLowerCase();
  if (type !== 'avatar' && type !== 'banner') {
    return sendJson(req, res, 400, { error: 'invalid_type', message: 'type must be avatar or banner' });
  }

  const userId = await authenticate(req, res);
  if (!userId) return;

  const retryUser = hitRateLimit(`delete:user:${userId}`, 30);
  if (retryUser) {
    return sendJson(req, res, 429, { error: 'rate_limited', message: 'Too many delete requests. Please wait a moment.' }, { 'retry-after': String(retryUser) });
  }

  const userDir = path.join(MEDIA_ROOT, userId);
  try {
    await withSlotLock(`${userId}:${type}`, async () => {
      const entries = await fsp.readdir(userDir, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.isFile() && entry.name.startsWith(`${type}.`)) {
          await fsp.unlink(path.join(userDir, entry.name)).catch(() => {});
        }
      }
      const remaining = await fsp.readdir(userDir).catch(() => []);
      if (remaining.length === 0) await fsp.rmdir(userDir).catch(() => {});
    });
    logInfo(`delete ok user=${userId} type=${type}`);
    sendJson(req, res, 200, { ok: true });
  } catch (err) {
    logError(`delete failed user=${userId} type=${type} error=${err?.message || err}`);
    sendJson(req, res, 500, { error: 'delete_failed', message: 'Fallback delete failed.' });
  }
}

// ---------- public media serving (Range capable) ----------
async function handleServe(req, res, url) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(req, res, 405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD, OPTIONS' });
  }

  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    return sendJson(req, res, 400, { error: 'bad_path' });
  }
  const match = /^\/media\/([^/]+)\/([^/]+)$/.exec(pathname);
  if (!match) return sendJson(req, res, 404, { error: 'not_found' });

  const [, userId, fileName] = match;
  if (!UUID_RE.test(userId) || !SLOT_RE.test(fileName)) {
    return sendJson(req, res, 404, { error: 'not_found' });
  }
  const filePath = path.join(MEDIA_ROOT, userId, fileName);
  if (!filePath.startsWith(MEDIA_ROOT + path.sep)) {
    return sendJson(req, res, 404, { error: 'not_found' });
  }

  let stat;
  try {
    stat = await fsp.stat(filePath);
  } catch {
    return sendJson(req, res, 404, { error: 'not_found' });
  }
  if (!stat.isFile()) return sendJson(req, res, 404, { error: 'not_found' });

  const ext = fileName.slice(fileName.lastIndexOf('.') + 1);
  const contentType = MIME_BY_EXT[ext] || 'application/octet-stream';
  const headers = {
    'content-type': contentType,
    'x-content-type-options': 'nosniff',
    'cache-control': 'public, max-age=86400',
    // Keep the shared Altare/Cloudflare edge from pinning an old slot file:
    // replacement URLs are cache-busted with ?v=<timestamp> for browsers, and
    // every new version must come from this origin immediately.
    'cdn-cache-control': 'no-store',
    'cloudflare-cdn-cache-control': 'no-store',
    'accept-ranges': 'bytes',
    'content-disposition': 'inline',
    'cross-origin-resource-policy': 'same-origin',
  };
  addCorsHeaders(req, headers);

  const size = stat.size;
  const rangeHeader = req.headers.range;
  if (rangeHeader) {
    const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(String(rangeHeader).trim());
    let start = 0;
    let end = size - 1;
    let valid = !!rangeMatch && (rangeMatch[1] !== '' || rangeMatch[2] !== '');
    if (valid) {
      if (rangeMatch[1] === '') {
        const suffix = Number(rangeMatch[2]);
        if (!Number.isSafeInteger(suffix) || suffix <= 0) valid = false;
        else start = Math.max(0, size - suffix);
      } else {
        start = Number(rangeMatch[1]);
        end = rangeMatch[2] === '' ? size - 1 : Number(rangeMatch[2]);
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start > end || start >= size) valid = false;
        else end = Math.min(end, size - 1);
      }
    }
    if (!valid) {
      res.writeHead(416, { ...headers, 'content-range': `bytes */${size}`, 'content-length': '0' });
      res.end();
      return;
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      ...headers,
      'content-range': `bytes ${start}-${end}/${size}`,
      'content-length': String(chunkSize),
    });
    if (req.method === 'HEAD') return res.end();
    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
    return;
  }

  res.writeHead(200, { ...headers, 'content-length': String(size) });
  if (req.method === 'HEAD') return res.end();
  const stream = fs.createReadStream(filePath);
  stream.on('error', () => res.destroy());
  stream.pipe(res);
}

// ---------- Supabase profiles webhook -> Telegram bot ----------
const seenWebhooks = new Map();
function webhookDuplicate(hash) {
  const now = Date.now();
  for (const [key, expires] of seenWebhooks) if (expires <= now) seenWebhooks.delete(key);
  if (seenWebhooks.has(hash)) return true;
  seenWebhooks.set(hash, now + 10 * 60_000);
  return false;
}
setInterval(() => {
  const now = Date.now();
  for (const [key, expires] of seenWebhooks) if (expires <= now) seenWebhooks.delete(key);
}, 5 * 60_000).unref();

function readLimitedBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    let chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > maxBytes) {
        tooLarge = true;
        chunks = [];
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) reject(apiError(413, 'payload_too_large'));
      else resolve(Buffer.concat(chunks));
    });
    req.on('error', () => reject(apiError(400, 'body_read_failed')));
    req.on('aborted', () => reject(apiError(400, 'request_aborted')));
  });
}

const MEDIA_EXT_TYPE = {
  mp4: 'Live Video',
  webm: 'Live Video',
  mov: 'Live Video',
  ogg: 'Live Video',
  gif: 'GIF / Animated',
  webp: 'GIF / Animated',
  jpg: 'Image',
  jpeg: 'Image',
  png: 'Image',
  avif: 'Image',
};

function classifyTypeFromUrl(raw) {
  const s = String(raw || '').trim();
  if (!s) return 'Removed';
  if (s.startsWith('data:')) {
    const mime = (/^data:([^;,]+)/i.exec(s) || [])[1]?.toLowerCase() || '';
    if (mime.startsWith('video/')) return 'Live Video';
    if (mime === 'image/gif' || mime === 'image/webp') return 'GIF / Animated';
    if (mime.startsWith('image/')) return 'Image';
    return 'Inline Data';
  }
  let ext = '';
  try {
    const u = new URL(s);
    const last = u.pathname.split('/').filter(Boolean).pop() || '';
    ext = (path.extname(last).slice(1) || '').toLowerCase();
  } catch {
    const clean = s.split(/[?#]/)[0];
    ext = (path.extname(clean).slice(1) || '').toLowerCase();
  }
  return MEDIA_EXT_TYPE[ext] || 'External Link / Unknown';
}

function classifyStorage(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('data:')) return 'Inline Data';
  try {
    const u = new URL(s);
    const host = u.hostname.toLowerCase();
    if (host === 'hreiomdmiqqazuxlvyep.supabase.co') return 'Supabase';
    if ((host === 'anixtv.buzz' || host === 'www.anixtv.buzz') && u.pathname.startsWith('/media/')) return 'VM Fallback';
    return 'External URL';
  } catch {
    return 'External URL';
  }
}

function cleanText(raw, maxLen) {
  return String(raw ?? '').replace(/\s+/g, ' ').trim().slice(0, maxLen);
}

function safeHttpUrl(raw) {
  const s = String(raw || '').trim();
  if (!s || s.length > 2000 || s.startsWith('data:')) return '';
  try {
    const u = new URL(s);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.toString().slice(0, 2000);
  } catch {
    return '';
  }
}

function buildProfileMessage(oldRecord, record, type) {
  const isInsert = type === 'INSERT';
  const oldRec = oldRecord && typeof oldRecord === 'object' ? oldRecord : {};
  const rec = record && typeof record === 'object' ? record : {};

  const mediaChanges = [];
  const buttons = [];
  const slots = [
    ['avatar_url', 'Avatar (Logo)', 'Open Avatar (Logo)'],
    ['banner_url', 'Banner', 'Open Banner'],
  ];
  for (const [field, label, buttonText] of slots) {
    const oldVal = typeof oldRec[field] === 'string' ? oldRec[field].trim() : '';
    const newVal = typeof rec[field] === 'string' ? rec[field].trim() : '';
    if (oldVal === newVal) continue;
    const action = !newVal ? 'removed' : !oldVal ? 'added' : 'updated';
    const href = action === 'removed' ? '' : safeHttpUrl(newVal);
    const storage = classifyStorage(newVal);
    const mediaType = classifyTypeFromUrl(newVal);
    mediaChanges.push({ label, action, type: mediaType, storage });
    if (href) {
      mediaChanges[mediaChanges.length - 1].href = href;
      mediaChanges[mediaChanges.length - 1].linkText = buttonText;
      buttons.push({ text: buttonText, url: href });
    }
  }

  // Name / username (and optionally email) changes. For INSERT we only report
  // media so brand-new signup rows don't spam the admin chat.
  const textChanges = [];
  if (!isInsert) {
    const nameOld = cleanText(oldRec.name, 120);
    const nameNew = cleanText(rec.name, 120);
    if (nameOld !== nameNew) {
      textChanges.push({ icon: '📝', label: 'Name', oldVal: nameOld, newVal: nameNew });
    }
    const userOld = cleanText(oldRec.username, 80).replace(/^@+/, '');
    const userNew = cleanText(rec.username, 80).replace(/^@+/, '');
    if (userOld !== userNew) {
      textChanges.push({ icon: '🏷️', label: 'Username', oldVal: userOld ? `@${userOld}` : '', newVal: userNew ? `@${userNew}` : '' });
    }
    if (INCLUDE_EMAIL) {
      const emailOld = cleanText(oldRec.email, 200);
      const emailNew = cleanText(rec.email, 200);
      if (emailOld !== emailNew) {
        textChanges.push({ icon: '📧', label: 'Email', oldVal: emailOld, newVal: emailNew });
      }
    }
  }

  if (!mediaChanges.length && !textChanges.length) return null;

  const displayName = cleanText(rec.name || rec.username, 120) || 'Unknown user';
  const usernameRaw = typeof rec.username === 'string' ? rec.username.trim().replace(/^@+/, '').slice(0, 80) : '';
  const username = usernameRaw ? ` (@${usernameRaw})` : '';
  const userId = cleanText(rec.id, 64);
  const title = mediaChanges.length
    ? '🖼️ <b>AnixTV profile media update</b>'
    : '👤 <b>AnixTV profile update</b>';
  let text = `${title}\n\n`;
  text += `👤 <b>User:</b> ${escapeHtml(displayName)}${escapeHtml(username)}\n`;
  if (userId) text += `🆔 <b>User ID:</b> <code>${escapeHtml(userId)}</code>\n`;
  if (INCLUDE_EMAIL && typeof rec.email === 'string' && rec.email.trim()) {
    text += `📧 <b>Email:</b> ${escapeHtml(cleanText(rec.email, 200))}\n`;
  }

  for (const change of mediaChanges) {
    text += `\n📝 <b>${change.label} ${change.action}</b>\n`;
    text += `• Type: ${change.type}\n`;
    if (change.storage) text += `• Storage: ${change.storage}\n`;
    if (change.href) {
      // Hide the raw URL behind a tap-friendly link; the full URL is in the button/link target.
      text += `🔗 <a href="${escapeHtml(change.href)}">${escapeHtml(change.linkText)}</a>\n`;
    } else if (change.action !== 'removed' && change.type === 'External Link / Unknown' && cleanText(rec[change.label === 'Banner' ? 'banner_url' : 'avatar_url'], 380)) {
      text += `🔗 External URL\n`;
    }
  }

  for (const change of textChanges) {
    text += `\n${change.icon} <b>${change.label} updated</b>\n`;
    if (change.oldVal) text += `• Old: ${escapeHtml(change.oldVal)}\n`;
    text += `• New: ${change.newVal ? escapeHtml(change.newVal) : '(empty)'}\n`;
  }

  return { text: text.trim().slice(0, 4000), buttons };
}

async function notifyBot(message) {
  if (!BOT_INTERNAL_SECRET) return false;
  try {
    const res = await fetch(BOT_NOTIFY_URL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-internal-secret': BOT_INTERNAL_SECRET,
      },
      body: JSON.stringify({
        text: message.text,
        buttons: message.buttons || [],
        source: 'profiles-webhook',
      }),
      signal: AbortSignal.timeout(12_000),
    });
    if (!res.ok) {
      logWarn(`bot notify failed HTTP ${res.status}`);
      return false;
    }
    return true;
  } catch (err) {
    logWarn(`bot notify failed: ${err?.message || err}`);
    return false;
  }
}

async function handleWebhook(req, res) {
  if (req.method !== 'POST') {
    return sendJson(req, res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
  }
  if (!WEBHOOK_SHARED_SECRET) {
    return sendJson(req, res, 503, { error: 'webhook_not_configured' });
  }
  const provided = req.headers['x-webhook-secret'];
  if (!safeEqualString(provided, WEBHOOK_SHARED_SECRET)) {
    drainRequest(req);
    return sendJson(req, res, 401, { error: 'unauthorized' });
  }

  let raw;
  try {
    raw = await readLimitedBody(req, 128 * 1024);
  } catch (err) {
    return sendJson(req, res, err?.status || 400, { error: err?.code || 'bad_request' });
  }

  let payload;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return sendJson(req, res, 400, { error: 'invalid_json' });
  }

  const schema = String(payload?.schema || '');
  const table = String(payload?.table || '');
  const type = String(payload?.type || '').toUpperCase();
  if (schema !== 'public' || table !== 'profiles') {
    return sendJson(req, res, 202, { ok: true, ignored: 'not_profiles' });
  }
  if (type !== 'INSERT' && type !== 'UPDATE') {
    return sendJson(req, res, 202, { ok: true, ignored: 'event_type' });
  }

  const dedupKey = crypto.createHash('sha256').update(raw).digest('hex');
  if (webhookDuplicate(dedupKey)) {
    return sendJson(req, res, 202, { ok: true, duplicate: true });
  }

  const message = buildProfileMessage(payload.old_record, payload.record, type);
  if (!message) return sendJson(req, res, 202, { ok: true, notified: 0 });

  const firstOk = await notifyBot(message);
  if (!firstOk) {
    (async () => {
      for (const delay of [2000, 5000]) {
        await new Promise((r) => setTimeout(r, delay));
        if (await notifyBot(message)) {
          logInfo('webhook bot notify succeeded after retry');
          return;
        }
      }
      seenWebhooks.delete(dedupKey);
      logWarn('webhook bot notify failed after retries');
    })().catch(() => {});
  }
  logInfo(`webhook processed type=${type} changes=1${firstOk ? '' : ' queued=1'}`);
  return sendJson(req, res, 202, { ok: true, notified: firstOk ? 1 : 0, queued: !firstOk });
}

// ---------- preflight CORS ----------
function handleOptions(req, res) {
  const origin = req.headers.origin;
  const headers = {
    'access-control-allow-methods': 'GET, HEAD, POST, DELETE, OPTIONS',
    'access-control-allow-headers': 'Authorization, Content-Type, Range',
    'access-control-max-age': '86400',
    'cache-control': 'no-store',
    'content-length': '0',
  };
  if (origin) {
    if (!ALLOWED_ORIGINS.has(origin)) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('Forbidden');
      return;
    }
    headers['access-control-allow-origin'] = origin;
    headers['access-control-allow-credentials'] = 'true';
    headers.vary = 'Origin';
  }
  res.writeHead(204, headers);
  res.end();
}

// ---------- stale temp cleanup ----------
async function cleanupStaleTemps(dir = MEDIA_ROOT) {
  let entries;
  try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      await cleanupStaleTemps(full);
    } else if (entry.isFile() && entry.name.startsWith('.upload-') && entry.name.endsWith('.tmp')) {
      try {
        const st = await fsp.stat(full);
        if (st.mtimeMs < cutoff) await fsp.unlink(full);
      } catch {}
    }
  }
}

// ---------- HTTP server ----------
const server = http.createServer(async (req, res) => {
  let url;
  try {
    url = new URL(req.url || '/', 'http://localhost');
  } catch {
    res.writeHead(400, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Bad Request');
    return;
  }

  try {
    if (req.method === 'OPTIONS') return handleOptions(req, res);

    if (url.pathname === '/health') {
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        return sendJson(req, res, 405, { error: 'method_not_allowed' }, { allow: 'GET, HEAD, OPTIONS' });
      }
      return sendJson(req, res, 200, { ok: true });
    }
    if (url.pathname === '/api/media/upload') return await handleUpload(req, res, url);
    if (url.pathname === '/api/media') return await handleDelete(req, res, url);
    if (url.pathname === '/api/webhooks/anixtv-events') return await handleWebhook(req, res);
    if (url.pathname === '/media' || url.pathname.startsWith('/media/')) return await handleServe(req, res, url);
    return sendJson(req, res, 404, { error: 'not_found' });
  } catch (err) {
    logError(`request failed method=${req.method} path=${url.pathname} error=${err?.message || err}`);
    if (!res.headersSent) sendJson(req, res, 500, { error: 'internal_error' });
    else res.destroy();
  }
});

server.requestTimeout = 180_000;
server.headersTimeout = 30_000;
server.keepAliveTimeout = 65_000;

server.on('error', (err) => {
  logError(`server error: ${err?.message || err}`);
  process.exit(1);
});

async function start() {
  await fsp.mkdir(MEDIA_ROOT, { recursive: true, mode: 0o700 });
  await fsp.chmod(MEDIA_ROOT, 0o700).catch(() => {});
  await cleanupStaleTemps().catch(() => {});
  setInterval(() => { cleanupStaleTemps().catch(() => {}); }, 60 * 60_000).unref();

  server.listen(PORT, HOST, () => {
    logInfo(`listening http://${HOST}:${PORT} public=${PUBLIC_BASE} origins=${[...ALLOWED_ORIGINS].join(',')}`);
  });
}

start().catch((err) => {
  logError(`startup failed: ${err?.stack || err}`);
  process.exit(1);
});

function shutdown(signal) {
  logInfo(`${signal} received, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
