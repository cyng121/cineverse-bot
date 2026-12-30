#!/usr/bin/env node
/**
 * Public gateway for the single Altare port (27030).
 *
 * /tmdb-api/*                   -> local TMDB proxy /api/*
 * /tmdb-image/*                 -> local TMDB proxy /image/*
 * /api/supabase/*               -> Supabase upstream (same-origin fallback when *.supabase.co is blocked)
 * /media/*                      -> local fallback media service (public files)
 * /api/media, /api/media/*      -> local fallback media service (upload/delete)
 * /api/webhooks/anixtv-events   -> local fallback media service (Supabase profiles webhook)
 * /health                       -> local fallback media service health
 * POST /api/presence/ping       -> anonymous active-tab heartbeat (in-memory)
 * GET  /internal/presence       -> aggregate live count (bot secret required)
 * everything else               -> local `serve -s dist` static server (SPA fallback)
 */
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';

const HOST = process.env.GATEWAY_HOST || '0.0.0.0';
const PORT = Number(process.env.GATEWAY_PORT || 27030);

// Anonymous live-visitor presence. A browser sends a random local ID while its
// tab is visible; only an aggregate count is exposed to the bot's private chat.
const PRESENCE_TTL_MS = 30_000;
const PRESENCE_MAX_IDS = 100_000;
const presence = new Map();

function prunePresence(now = Date.now()) {
  for (const [id, seenAt] of presence) {
    if (now - seenAt > PRESENCE_TTL_MS) presence.delete(id);
  }
}

const presenceCleanup = setInterval(() => prunePresence(), PRESENCE_TTL_MS);
presenceCleanup.unref();

function readSmallJson(req, limit = 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('too_large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      } catch {
        reject(new Error('invalid_json'));
      }
    });
    req.on('error', reject);
  });
}

async function handlePresencePing(req, res) {
  try {
    const payload = await readSmallJson(req);
    const id = typeof payload?.id === 'string' ? payload.id : '';
    if (!/^[A-Za-z0-9_-]{8,64}$/.test(id)) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
      res.end(JSON.stringify({ ok: false, error: 'invalid_id' }));
      return;
    }
    const now = Date.now();
    if (presence.size > PRESENCE_MAX_IDS) prunePresence(now);
    if (presence.size < PRESENCE_MAX_IDS || presence.has(id)) presence.set(id, now);
    res.writeHead(204, { 'cache-control': 'no-store' });
    res.end();
  } catch {
    if (!res.headersSent) {
      res.writeHead(400, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    }
    res.end(JSON.stringify({ ok: false, error: 'invalid_request' }));
  }
}

function handlePresenceStats(req, res) {
  const expected = process.env.PRESENCE_STATS_SECRET || '';
  const provided = String(req.headers['x-presence-secret'] || '');
  const expectedBuf = Buffer.from(expected);
  const providedBuf = Buffer.from(provided);
  const allowed = expectedBuf.length > 0 && expectedBuf.length === providedBuf.length
    && crypto.timingSafeEqual(expectedBuf, providedBuf);
  if (!allowed) {
    res.writeHead(403, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
    res.end(JSON.stringify({ ok: false }));
    return;
  }
  const now = Date.now();
  prunePresence(now);
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify({
    ok: true,
    live: presence.size,
    windowSeconds: PRESENCE_TTL_MS / 1000,
    checkedAt: new Date(now).toISOString(),
  }));
}

const STATIC_HOST = process.env.STATIC_HOST || '127.0.0.1';
const STATIC_PORT = Number(process.env.STATIC_PORT || 27033);

const TMDB_HOST = process.env.TMDB_PROXY_HOST || '127.0.0.1';
const TMDB_PORT = Number(process.env.TMDB_PROXY_PORT || 27032);

const MEDIA_HOST = process.env.MEDIA_HOST || '127.0.0.1';
const MEDIA_PORT = Number(process.env.MEDIA_PORT || 27034);

const SUPABASE_HOST = process.env.SUPABASE_HOST || 'hreiomdmiqqazuxlvyep.supabase.co';
const SUPABASE_PORT = Number(process.env.SUPABASE_PORT || 443);
const SUPABASE_ALLOWED = /^(rest|auth|storage|realtime|functions)\/v\d+(\/|$)/;
const SUPABASE_SKIP_REQ = new Set([
  'host',
  'cf-connecting-ip',
  'x-forwarded-for',
  'x-real-ip',
  'cookie',
  'origin',
  'referer',
]);

const ts = () => new Date().toISOString();
const log = (...args) => console.log(ts(), '[gateway]', ...args);
const fail = (...args) => console.error(ts(), '[gateway]', ...args);

function routeFor(rawUrl) {
  const url = new URL(rawUrl || '/', 'http://localhost');
  const pathname = url.pathname;

  const mapPrefix = (prefix, replacement) => {
    const rest = pathname.slice(prefix.length);
    if (!rest || rest === '/') return `${replacement}${url.search}`;
    return `${replacement}${rest}${url.search}`;
  };

  const media = (service = 'media') => ({
    protocol: 'http',
    host: MEDIA_HOST,
    port: MEDIA_PORT,
    path: rawUrl || '/',
    service,
  });

  if (pathname === '/tmdb-api' || pathname.startsWith('/tmdb-api/')) {
    return { protocol: 'http', host: TMDB_HOST, port: TMDB_PORT, path: mapPrefix('/tmdb-api', '/api'), service: 'tmdb' };
  }
  if (pathname === '/tmdb-image' || pathname.startsWith('/tmdb-image/')) {
    return { protocol: 'http', host: TMDB_HOST, port: TMDB_PORT, path: mapPrefix('/tmdb-image', '/image'), service: 'tmdb' };
  }
  if (pathname === '/api/supabase' || pathname.startsWith('/api/supabase/')) {
    const rest = pathname.slice('/api/supabase'.length).replace(/^\/+/, '');
    if (!SUPABASE_ALLOWED.test(rest)) {
      return { status: 404, body: 'Not found', service: 'supabase' };
    }
    return {
      protocol: 'https',
      host: SUPABASE_HOST,
      port: SUPABASE_PORT,
      path: `/${rest}${url.search}`,
      service: 'supabase',
      skipReq: SUPABASE_SKIP_REQ,
      noStore: true,
    };
  }
  if (pathname === '/media' || pathname.startsWith('/media/')) {
    return media('media-files');
  }
  if (pathname === '/api/media' || pathname.startsWith('/api/media/')) {
    return media('media-api');
  }
  if (pathname === '/api/webhooks/anixtv-events') {
    return media('media-webhook');
  }
  if (pathname === '/health') {
    return media('media-health');
  }
  return { protocol: 'http', host: STATIC_HOST, port: STATIC_PORT, path: rawUrl || '/', service: 'static' };
}

function forward(req, res, target) {
  if (target.status) {
    res.writeHead(target.status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
    res.end(target.body || '');
    return;
  }

  const headers = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (target.skipReq && target.skipReq.has(key.toLowerCase())) continue;
    headers[key] = value;
  }

  if (target.protocol === 'https') {
    headers.host = target.host;
  } else {
    headers.host = `${target.host}:${target.port}`;
    headers['x-forwarded-host'] = req.headers.host || '';
    const proto = req.socket.encrypted ? 'https' : (req.headers['x-forwarded-proto'] || 'http');
    headers['x-forwarded-proto'] = String(proto).split(',')[0].trim();
    if (req.socket.remoteAddress) headers['x-forwarded-for'] = req.socket.remoteAddress;
  }

  const transport = target.protocol === 'https' ? https : http;
  const options = {
    host: target.host,
    port: target.port,
    method: req.method,
    path: target.path,
    headers,
  };
  if (target.protocol === 'https') options.servername = target.host;

  const upstream = transport.request(options, (upstreamRes) => {
    const outHeaders = { ...upstreamRes.headers };
    if (target.noStore) outHeaders['cache-control'] = 'no-store';
    res.writeHead(upstreamRes.statusCode || 502, outHeaders);
    upstreamRes.pipe(res);
  });

  upstream.on('error', (error) => {
    fail(`${req.method} ${req.url} -> ${target.service} error: ${error?.message || error}`);
    if (!res.headersSent) {
      res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      res.end('Bad Gateway');
    } else {
      res.destroy();
    }
  });

  req.on('aborted', () => upstream.destroy());
  req.pipe(upstream);
}

const server = http.createServer((req, res) => {
  const pathname = new URL(req.url || '/', 'http://localhost').pathname;
  if (pathname === '/api/presence/ping') {
    if (req.method !== 'POST') {
      res.writeHead(405, { allow: 'POST', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    void handlePresencePing(req, res);
    return;
  }
  if (pathname === '/internal/presence') {
    if (req.method !== 'GET') {
      res.writeHead(405, { allow: 'GET', 'cache-control': 'no-store' });
      res.end();
      return;
    }
    handlePresenceStats(req, res);
    return;
  }
  const target = routeFor(req.url);
  forward(req, res, target);
});

server.on('error', (error) => {
  fail('server error:', error?.message || error);
  process.exit(1);
});

server.listen(PORT, HOST, () => {
  log(`listening on http://${HOST}:${PORT}`);
  log(`routes: /tmdb-api -> ${TMDB_HOST}:${TMDB_PORT}/api, /tmdb-image -> ${TMDB_HOST}:${TMDB_PORT}/image, /api/supabase -> https://${SUPABASE_HOST}, /media + /api/media + /api/webhooks + /health -> http://${MEDIA_HOST}:${MEDIA_PORT}, rest -> ${STATIC_HOST}:${STATIC_PORT}`);
});

function shutdown(signal) {
  log(`${signal} received, shutting down`);
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 2_000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
