// src/env.ts
var num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) && v !== void 0 && v !== "" ? n : d;
};
var bool = (v, dflt) => {
  if (v === void 0 || v === "") return dflt;
  return !["0", "false", "no", "off"].includes(v.trim().toLowerCase());
};
var list = (v) => (v ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
function missingRequired(env) {
  const required = [
    ["SUPABASE_SERVICE_ROLE_KEY", env.SUPABASE_SERVICE_ROLE_KEY],
    ["TELEGRAM_BOT_TOKEN", env.TELEGRAM_BOT_TOKEN],
    ["TELEGRAM_WEBHOOK_SECRET", env.TELEGRAM_WEBHOOK_SECRET],
    ["SETUP_KEY", env.SETUP_KEY],
    ["TMDB_READ_TOKEN", env.TMDB_READ_TOKEN],
    ["SUPABASE_URL", env.SUPABASE_URL],
    ["SITE_URL", env.SITE_URL],
    ["ADMIN_CHAT_IDS", env.ADMIN_CHAT_IDS]
  ];
  return required.filter(([, v]) => !v || !String(v).trim()).map(([k]) => k);
}

// src/util.ts
function timingSafeEqual(a, b) {
  const len = Math.max(a.length, b.length, 1);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i++) {
    const ca = i < a.length ? a.charCodeAt(i) : 0;
    const cb = i < b.length ? b.charCodeAt(i) : 0;
    diff |= ca ^ cb;
  }
  return diff === 0;
}
function chunkText(text, max = 3900) {
  if (text.length <= max) return [text];
  const out = [];
  let rest = text;
  while (rest.length > max) {
    let cut = rest.lastIndexOf("\n", max);
    if (cut < Math.floor(max / 2)) cut = max;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n/, "");
  }
  if (rest) out.push(rest);
  return out;
}
var clampInt = (n, lo, hi, dflt) => Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.trunc(n))) : dflt;
var sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// src/supabase.ts
function authHeaders(key) {
  return key.startsWith("sb_secret_") ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };
}
var sleep2 = (ms) => new Promise((r) => setTimeout(r, ms));
var Db = class {
  url;
  key;
  constructor(url, key) {
    this.url = url;
    this.key = key;
  }
  headers(extra = {}) {
    return { ...authHeaders(this.key), "Content-Type": "application/json", ...extra };
  }
  /** v2: 10s timeout on every call; idempotent GETs retry once on 5xx/network errors. */
  async call(path, init) {
    const attempts = (init.method ?? "GET").toUpperCase() === "GET" ? 2 : 1;
    let lastErr;
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const res = await fetch(`${this.url}/rest/v1/${path}`, {
          ...init,
          signal: AbortSignal.timeout(1e4)
        });
        if (res.ok) return res;
        if (res.status < 500 || attempt === attempts) {
          throw new Error(`Supabase ${res.status} on ${path.split("?")[0]}: ${(await res.text()).slice(0, 200)}`);
        }
        lastErr = new Error(`Supabase ${res.status} on ${path.split("?")[0]}`);
      } catch (e) {
        if (e instanceof Error && e.message.startsWith("Supabase 4")) throw e;
        lastErr = e;
        if (attempt === attempts) throw e;
      }
      await sleep2(300 * attempt);
    }
    throw lastErr;
  }
  async select(table, query = "") {
    const res = await this.call(`${table}?${query}`, { headers: this.headers() });
    return await res.json();
  }
  async count(table, query = "") {
    const res = await this.call(`${table}?select=*${query ? "&" + query : ""}`, {
      headers: this.headers({ Prefer: "count=exact", Range: "0-0" })
    });
    const m = (res.headers.get("content-range") ?? "").match(/\/(\d+)$/);
    return m ? Number(m[1]) : 0;
  }
  /** Insert rows. With onConflict, duplicates are skipped and only NEW rows are returned. */
  async insert(table, rows, onConflict) {
    const q = onConflict ? `?on_conflict=${onConflict}` : "";
    const prefer = onConflict ? "resolution=ignore-duplicates,return=representation" : "return=representation";
    const res = await this.call(`${table}${q}`, {
      method: "POST",
      headers: this.headers({ Prefer: prefer }),
      body: JSON.stringify(rows)
    });
    return await res.json();
  }
  async upsert(table, rows, onConflict) {
    await this.call(`${table}?on_conflict=${onConflict}`, {
      method: "POST",
      headers: this.headers({ Prefer: "resolution=merge-duplicates,return=minimal" }),
      body: JSON.stringify(rows)
    });
  }
  async update(table, query, patch) {
    const res = await this.call(`${table}?${query}`, {
      method: "PATCH",
      headers: this.headers({ Prefer: "return=representation" }),
      body: JSON.stringify(patch)
    });
    return await res.json();
  }
  async remove(table, query) {
    const res = await this.call(`${table}?${query}`, {
      method: "DELETE",
      headers: this.headers({ Prefer: "return=representation" })
    });
    return await res.json();
  }
  async getState(key) {
    const rows = await this.select("bot_state", `key=eq.${encodeURIComponent(key)}&select=value`);
    return rows[0]?.value ?? null;
  }
  async setState(key, value) {
    await this.upsert("bot_state", { key, value, updated_at: (/* @__PURE__ */ new Date()).toISOString() }, "key");
  }
  /**
   * v2: claim a Telegram update_id exactly once, so a Telegram redelivery
   * cannot run /announce or /ban twice. Uses bot_processed_updates
   * (sql/002) when present and falls back to bot_state before that migration.
   * Returns true if this delivery is the first one.
   */
  async claimUpdate(updateId) {
    try {
      const rows = await this.insert("bot_processed_updates", { update_id: updateId }, "update_id");
      return rows.length > 0;
    } catch {
      const key = `update:${updateId}`;
      if (await this.getState(key).catch(() => null)) return false;
      await this.setState(key, { at: Date.now() }).catch(() => {
      });
      return true;
    }
  }
  async audit(actor, action, details = {}) {
    try {
      await this.insert("bot_audit_log", { actor, action, details });
    } catch (e) {
      console.error("audit failed", e);
    }
  }
};

// src/telegram.ts
var esc = (s) => String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
async function tg(env, method, body) {
  let last = null;
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(1e4)
      });
      const json = await res.json().catch(() => null);
      last = json;
      if (json?.ok) return json;
      const retryAfter = Number(json?.parameters?.retry_after ?? 0);
      const retryable = res.status === 429 || res.status >= 500;
      if (!retryable || attempt === 3) return json ?? { ok: false, description: `HTTP ${res.status}` };
      await sleep(retryAfter > 0 ? retryAfter * 1e3 : 500 * attempt);
    } catch (e) {
      last = { ok: false, description: e.message };
      if (attempt === 3) return last;
      await sleep(500 * attempt);
    }
  }
  return last;
}
async function send(env, chatId, html, keyboard) {
  const chunks = chunkText(html);
  for (let i = 0; i < chunks.length; i++) {
    await tg(env, "sendMessage", {
      chat_id: chatId,
      text: chunks[i],
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...keyboard && i === 0 ? { reply_markup: keyboard } : {}
    });
  }
}
async function notifyAdmins(env, html) {
  await Promise.allSettled(list(env.ADMIN_CHAT_IDS).map((id) => send(env, id, html)));
}
async function editMessage(env, chatId, messageId, html) {
  await tg(env, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: html.slice(0, 3900),
    parse_mode: "HTML",
    disable_web_page_preview: true
  });
}
async function answerCallback(env, callbackId, text) {
  await tg(env, "answerCallbackQuery", { callback_query_id: callbackId, ...text ? { text: text.slice(0, 200) } : {} });
}
async function sendPhotoOrText(env, chatId, photoUrl, html, keyboard) {
  if (photoUrl) {
    const tooLong = html.length > 1e3;
    const firstLine = html.split("\n")[0];
    const caption = tooLong ? `${firstLine.slice(0, 900)}

?? Full details below.` : html;
    const r2 = await tg(env, "sendPhoto", {
      chat_id: chatId,
      photo: photoUrl,
      caption,
      parse_mode: "HTML",
      ...keyboard && !tooLong ? { reply_markup: keyboard } : {}
    });
    if (r2?.ok) {
      if (tooLong) await send(env, chatId, html, keyboard);
      return true;
    }
  }
  const plain = photoUrl ? `${html}

\u{1F5BC} <a href="${esc(photoUrl).replace(/"/g, "&quot;")}">View poster</a>` : html;
  const r = await tg(env, "sendMessage", {
    chat_id: chatId,
    text: plain.slice(0, 3900),
    parse_mode: "HTML",
    disable_web_page_preview: true,
    ...keyboard ? { reply_markup: keyboard } : {}
  });
  return !!r?.ok;
}

// src/jobs/feedback.ts
var stars = (n) => "\u2605".repeat(n) + "\u2606".repeat(Math.max(0, 5 - n));
function describe(f) {
  return `\u{1F4DD} <b>New feedback #${f.id}</b>
${stars(f.rating)} from ${esc(f.user_name)}

${esc(f.message.slice(0, 500))}

Show it on the site: <code>/approve ${f.id}</code>
Delete it: <code>/reject ${f.id}</code>`;
}
var feedbackKeyboard = (id) => ({
  inline_keyboard: [[
    { text: "\u2705 Approve", callback_data: `fb:approve:${id}` },
    { text: "\u{1F5D1} Reject", callback_data: `fb:reject:${id}` }
  ]]
});
async function runFeedback(env, db) {
  const rows = await db.select("site_feedback", "status=eq.pending&notified=eq.false&order=id.asc&limit=10");
  let sent = 0;
  for (const f of rows) {
    const results = await Promise.allSettled(
      list(env.ADMIN_CHAT_IDS).map((id) => sendPhotoOrText(env, id, f.image_url, describe(f), feedbackKeyboard(f.id)))
    );
    const delivered = results.some((r) => r.status === "fulfilled" && r.value);
    if (!delivered) continue;
    sent++;
    await db.update("site_feedback", `id=eq.${f.id}`, { notified: true });
  }
  return sent;
}
async function deleteFeedbackImage(env, imageUrl) {
  if (!imageUrl) return;
  const m = imageUrl.match(/\/storage\/v1\/object\/public\/feedback\/(.+)$/);
  if (!m) return;
  const base = env.SUPABASE_URL.replace(/\/+$/, "");
  const key = env.SUPABASE_SERVICE_ROLE_KEY;
  const headers = key.startsWith("sb_secret_") ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };
  await fetch(`${base}/storage/v1/object/feedback/${m[1]}`, { method: "DELETE", headers }).catch(() => {
  });
}

// src/tmdb.ts
var titleOf = (m) => m.title || m.name || "Untitled";
async function tmdbGet(env, path, params) {
  const qs = new URLSearchParams({ language: "en-US", include_adult: "false", ...params });
  const res = await fetch(`https://api.themoviedb.org/3${path}?${qs}`, {
    headers: { Authorization: `Bearer ${env.TMDB_READ_TOKEN}`, Accept: "application/json" },
    signal: AbortSignal.timeout(1e4)
  });
  if (!res.ok) throw new Error(`TMDB ${res.status} on ${path}`);
  return await res.json();
}
async function tmdbList(env, path, params) {
  const data = await tmdbGet(env, path, params);
  return data.results ?? [];
}
var posterUrl = (path, size = "w500") => !path ? "" : path.startsWith("http") ? path : `https://image.tmdb.org/t/p/${size}${path}`;
var itemTitle = titleOf;
var itemYear = (m) => (m.release_date || m.first_air_date || "").slice(0, 4);
async function searchMedia(env, query) {
  const [movies, shows] = await Promise.all([
    tmdbList(env, "/search/movie", { query }),
    tmdbList(env, "/search/tv", { query })
  ]);
  return [...movies.map((m) => ({ ...m, media_type: "movie" })), ...shows.map((t) => ({ ...t, media_type: "tv" }))].sort((a, b) => (b.popularity ?? 0) - (a.popularity ?? 0)).slice(0, 5);
}
async function trending(env, kind) {
  return tmdbList(env, `/trending/${kind}/week`, {});
}
async function titleDetails(env, type, id) {
  return tmdbGet(env, `/${type}/${id}`, { append_to_response: "external_ids,credits,recommendations" });
}
async function titleCredits(env, type, id) {
  return tmdbGet(env, `/${type}/${id}/credits`, {});
}
async function titleRecommendations(env, type, id) {
  const data = await tmdbGet(env, `/${type}/${id}/recommendations`, {});
  return data.results ?? [];
}
async function watchProviders(env, type, id) {
  const region = env.TMDB_REGION?.trim() || "IN";
  const data = await tmdbGet(env, `/${type}/${id}/watch/providers`, {});
  return data?.results?.[region] ?? null;
}
async function seasonDetails(env, tvId, season) {
  return tmdbGet(env, `/tv/${tvId}/season/${season}`, {});
}
async function episodeDetails(env, tvId, season, episode) {
  return tmdbGet(env, `/tv/${tvId}/season/${season}/episode/${episode}`, {});
}
async function personSearch(env, query) {
  const data = await tmdbGet(env, "/search/person", { query });
  return (data.results ?? []).slice(0, 5);
}
async function personDetails(env, id) {
  return tmdbGet(env, `/person/${id}`, { append_to_response: "combined_credits" });
}
async function topRated(env, type) {
  return tmdbList(env, `/${type}/top_rated`, {});
}
async function popularList(env, type) {
  return tmdbList(env, `/${type}/popular`, {});
}
async function upcomingList(env, type) {
  return tmdbList(env, type === "movie" ? "/movie/upcoming" : "/tv/on_the_air", {});
}
async function resolveTitleId(env, type, text) {
  const t = text.trim();
  if (/^\d+$/.test(t)) return Number(t);
  const items = await tmdbList(env, `/search/${type}`, { query: t });
  return items[0]?.id ?? null;
}

// src/channel.ts
var CONFIG = "broadcast_channel_v1";
var DAY = 864e5;
var getChannel = (db) => db.getState(CONFIG);
var setupKey = (owner) => `channel_setup_pending:${owner}`;
var ownerAllowed = (env, id) => list(env.ADMIN_CHAT_IDS).includes(id);
function boundedHtml(value, max) {
  let result = "";
  for (const character of (value ?? "").replace(/\s+/g, " ").trim()) {
    const encoded = esc(character);
    if (result.length + encoded.length > max - 1) return result + "\u2026";
    result += encoded;
  }
  return result;
}
function channelSiteButton(env, link) {
  const base = new URL(env.SITE_URL);
  let url = base.href;
  try {
    const candidate = new URL(link || "/", base);
    if (candidate.origin === base.origin && /^https?:$/.test(candidate.protocol)) url = candidate.href;
  } catch {
  }
  return { inline_keyboard: [[{ text: "\u{1F517} Open AnixTV", url }]] };
}
function invitation(raw) {
  return raw && /^https:\/\/t\.me\/(?:\+[A-Za-z0-9_-]+|[A-Za-z0-9_]+)$/.test(raw) ? raw : void 0;
}
async function beginChannelSetup(env, db, ownerId, joinUrl) {
  if (!ownerAllowed(env, ownerId)) throw new Error("Owner access required");
  await db.setState(setupKey(ownerId), { at: Date.now(), joinUrl: invitation(joinUrl) });
}
async function connectChannel(env, db, ownerId, target, joinUrl) {
  if (!ownerAllowed(env, ownerId)) throw new Error("Owner access required");
  if (!/^(@[A-Za-z0-9_]+|-100\d+)$/.test(target)) {
    throw new Error("Use a channel @username or forward a channel post after /connectchannel.");
  }
  const [me, chat] = await Promise.all([
    tg(env, "getMe", {}),
    tg(env, "getChat", { chat_id: target })
  ]);
  if (!me?.ok || !chat?.ok || chat.result.type !== "channel") {
    throw new Error("Channel not found. Add this bot as a channel administrator first.");
  }
  const chatId = String(chat.result.id);
  const [owner, bot] = await Promise.all([
    tg(env, "getChatMember", { chat_id: chatId, user_id: ownerId }),
    tg(env, "getChatMember", { chat_id: chatId, user_id: me.result.id })
  ]);
  if (!owner?.ok || !["creator", "administrator"].includes(owner.result.status)) {
    throw new Error("Your Telegram account must own or administer this channel.");
  }
  if (!bot?.ok || bot.result.status !== "administrator" || !bot.result.can_post_messages) {
    throw new Error("Enable Post Messages for the bot in the channel administrators settings.");
  }
  const old = await getChannel(db);
  const resolvedJoin = invitation(joinUrl) || invitation(env.CHANNEL_JOIN_URL) || (chat.result.username ? `https://t.me/${chat.result.username}` : void 0);
  if (old?.chatId === chatId) {
    const updated = old.joinUrl || !resolvedJoin ? old : { ...old, joinUrl: resolvedJoin };
    if (updated !== old) await db.setState(CONFIG, updated);
    await db.setState(setupKey(ownerId), { at: 0 });
    return updated;
  }
  const newest = await db.select("site_notifications", "select=id&order=id.desc&limit=1");
  const config = {
    chatId,
    ownerId,
    title: String(chat.result.title || "AnixTV Updates"),
    connectedAt: (/* @__PURE__ */ new Date()).toISOString(),
    joinUrl: resolvedJoin
  };
  await db.setState(`channel_feed:${chatId}`, { id: newest[0]?.id ?? 0 });
  await db.setState(CONFIG, config);
  await db.setState(setupKey(ownerId), { at: 0 });
  await enqueueChannel(env, db, "welcome", {
    html: "\u{1F3AC} <b>Welcome to AnixTV Updates</b>\n\n\u{1F338} Movie, TV and anime release posters\n\u{1F5D3}\uFE0F Upcoming titles\n\u{1F680} Published site updates\n\u{1F7E2} Website availability updates\n\nReact to posts to let us know what you like!\n\n<i>Release information comes from TMDB. Release checks run every 6 hours.</i>",
    keyboard: channelSiteButton(env)
  });
  await db.audit(`telegram:${ownerId}`, "channel_connected", { chat_id: chatId });
  return config;
}
async function handleChannelForward(env, db, message) {
  if (message?.chat?.type !== "private" || String(message?.from?.id) !== String(message.chat.id) || !ownerAllowed(env, String(message.from.id))) return null;
  const forwarded = message.forward_origin?.type === "channel" ? message.forward_origin.chat : message.forward_from_chat;
  if (forwarded?.type !== "channel") return null;
  const ownerId = String(message.from.id);
  const pending = await db.getState(setupKey(ownerId));
  const pendingValid = !!pending && Date.now() - pending.at <= 36e5;
  const existing = await getChannel(db);
  if (!pendingValid && existing && existing.chatId !== String(forwarded.id)) {
    return "A different channel is already connected. Send /connectchannel to switch, then forward a post from the new channel.";
  }
  const config = await connectChannel(env, db, ownerId, String(forwarded.id), pendingValid ? pending.joinUrl : void 0);
  await drainChannelOutbox(env, db);
  return `\u2705 Connected <b>${esc(config.title)}</b>.
New release posters, published site updates and website status changes will be posted there.
Your admin commands and profile/user alerts stay in this private chat.`;
}
async function disconnectChannel(env, db, ownerId) {
  if (!ownerAllowed(env, ownerId)) throw new Error("Owner access required");
  await db.setState(CONFIG, null);
  await db.setState(setupKey(ownerId), { at: 0 });
}
async function enqueueChannel(_env, db, eventId, message, sourceCreatedAt) {
  const config = await getChannel(db);
  if (!config || sourceCreatedAt && Date.parse(sourceCreatedAt) < Date.parse(config.connectedAt)) return;
  const value = {
    ...message,
    chatId: config.chatId,
    done: false,
    attempts: 0,
    expiresAt: new Date(Date.now() + 7 * DAY).toISOString()
  };
  await db.insert("bot_state", {
    key: `channel_out:${config.chatId}:${eventId}`,
    value,
    updated_at: (/* @__PURE__ */ new Date()).toISOString()
  }, "key");
}
function channelNotice(env, notice) {
  const release = notice.kind === "release";
  return {
    html: `${release ? "\u{1F3AC}" : "\u{1F680}"} <b>${release ? "ANIXTV RELEASES" : "ANIXTV SITE UPDATE"}</b>

<b>${boundedHtml(notice.title, 220)}</b>

${boundedHtml(notice.body, 420)}`,
    photo: release ? posterUrl(notice.image_url) || null : null,
    keyboard: channelSiteButton(env, notice.link)
  };
}
var feedRun = null;
function runChannelFeed(env, db) {
  if (feedRun) return feedRun;
  const run = (async () => {
    const config = await getChannel(db);
    if (!config) return;
    const key = `channel_feed:${config.chatId}`;
    const cursor = await db.getState(key);
    if (!cursor) throw new Error("Channel feed baseline missing; reconnect the channel.");
    const notices = await db.select(
      "site_notifications",
      `id=gt.${cursor.id}&order=id.asc&limit=100&select=id,kind,title,body,image_url,link,created_at,expires_at`
    );
    for (const notice of notices) {
      if (["release", "update", "announcement"].includes(notice.kind) && (!notice.expires_at || Date.parse(notice.expires_at) > Date.now())) {
        await enqueueChannel(env, db, `notification:${notice.id}`, channelNotice(env, notice), notice.created_at);
      }
      await db.setState(key, { id: notice.id });
    }
  })();
  feedRun = run;
  const clear = () => {
    if (feedRun === run) feedRun = null;
  };
  void run.then(clear, clear);
  return run;
}
var lastPost = 0;
async function post(env, chatId, method, data) {
  const delay = lastPost + 1100 - Date.now();
  if (delay > 0) await sleep(delay);
  lastPost = Date.now();
  return tg(env, method, { chat_id: chatId, ...data });
}
var deliveryRun = null;
function drainChannelOutbox(env, db) {
  if (deliveryRun) return deliveryRun;
  const run = (async () => {
    const config = await getChannel(db);
    if (!config) return;
    const rows = await db.select(
      "bot_state",
      `key=like.channel_out:${config.chatId}:*&value->>done=eq.false&select=key,value&order=updated_at.asc&limit=20`
    );
    for (const row of rows) {
      if ((await getChannel(db))?.chatId !== config.chatId) return;
      const event = row.value;
      if (event.chatId !== config.chatId) continue;
      if (Date.parse(event.expiresAt) <= Date.now()) {
        await db.setState(row.key, { ...event, done: true });
        continue;
      }
      let result;
      const markup = event.keyboard ? { reply_markup: event.keyboard } : {};
      if (event.photo) {
        result = await post(env, config.chatId, "sendPhoto", {
          photo: event.photo,
          caption: event.html,
          parse_mode: "HTML",
          ...markup
        });
      }
      if (!result?.ok && result?.error_code !== 403) {
        result = await post(env, config.chatId, "sendMessage", {
          text: event.html,
          parse_mode: "HTML",
          disable_web_page_preview: true,
          ...markup
        });
      }
      event.attempts++;
      if (result?.ok) {
        event.done = true;
        event.messageId = result.result?.message_id;
      }
      await db.setState(row.key, event);
      if (!result?.ok) {
        const last = await db.getState("channel_delivery_warning");
        if (!last || Date.now() - last.at > 36e5) {
          await db.setState("channel_delivery_warning", { at: Date.now() });
          await notifyAdmins(env, "\u26A0\uFE0F A channel post is waiting for retry. Check the bot\u2019s Post Messages permission in your channel.");
        }
        if (result?.error_code === 403) return;
      }
    }
  })();
  deliveryRun = run;
  const clear = () => {
    if (deliveryRun === run) deliveryRun = null;
  };
  void run.then(clear, clear);
  return run;
}
async function recordChannelSiteStatus(db, online) {
  const old = await db.getState("channel_site_status_v1");
  const samples = (old?.samples ?? []).filter((sample) => sample.at > Date.now() - DAY);
  samples.push({ at: Date.now(), ok: online });
  await db.setState("channel_site_status_v1", {
    online,
    checkedAt: (/* @__PURE__ */ new Date()).toISOString(),
    samples: samples.slice(-300)
  });
}
async function channelDailyStatus(env, db) {
  const status = await db.getState("channel_site_status_v1");
  if (!status || Date.now() - Date.parse(status.checkedAt) > 15 * 6e4) return;
  const samples = status.samples.filter((sample) => sample.at > Date.now() - DAY);
  if (!samples.length) return;
  const pct = (100 * samples.filter((sample) => sample.ok).length / samples.length).toFixed(1);
  await enqueueChannel(env, db, `daily-status:${(/* @__PURE__ */ new Date()).toISOString().slice(0, 10)}`, {
    html: `${status.online ? "\u{1F7E2}" : "\u{1F534}"} <b>AnixTV daily website status</b>

Website: ${status.online ? "Online" : "Temporarily unavailable"}
\u{1F4CA} Sampled uptime: <b>${pct}%</b>
<i>Based on available website checks from the last 24 hours.</i>`,
    keyboard: channelSiteButton(env)
  });
}

// src/jobs/health.ts
function checks(env) {
  const sb = authHeaders(env.SUPABASE_SERVICE_ROLE_KEY);
  return [
    { name: "Website", url: env.SITE_URL, okIf: (s) => s >= 200 && s < 400 },
    { name: "Supabase database", url: `${env.SUPABASE_URL}/rest/v1/profiles?select=id&limit=1`, headers: sb },
    { name: "Supabase auth", url: `${env.SUPABASE_URL}/auth/v1/health`, headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY } },
    { name: "TMDB API", url: "https://api.themoviedb.org/3/configuration", headers: { Authorization: `Bearer ${env.TMDB_READ_TOKEN}` } }
  ];
}
async function runOne(c) {
  const t0 = Date.now();
  try {
    const res = await fetch(c.url, { headers: c.headers, signal: AbortSignal.timeout(8e3), redirect: "follow" });
    const ok = (c.okIf ?? ((s) => s === 200))(res.status);
    return { name: c.name, ok, status: res.status, ms: Date.now() - t0 };
  } catch (e) {
    return { name: c.name, ok: false, status: e.name === "TimeoutError" ? "timeout" : "unreachable", ms: Date.now() - t0 };
  }
}
function summariseUptime(rows) {
  const by = /* @__PURE__ */ new Map();
  for (const r of rows) {
    const cur = by.get(r.check_name) ?? { ok: 0, total: 0 };
    cur.total++;
    if (r.ok) cur.ok++;
    by.set(r.check_name, cur);
  }
  return [...by.entries()].map(([name, v]) => ({ name, pct: v.total ? Math.round(v.ok / v.total * 1e3) / 10 : 100, total: v.total })).sort((a, b) => a.pct - b.pct);
}
async function runHealth(env, db, alert) {
  const results = await Promise.all(checks(env).map(runOne));
  if (!alert) return results;
  const website = results.find((result) => result.name === "Website");
  if (website) await recordChannelSiteStatus(db, website.ok);
  await db.insert("bot_health_history", results.map((r) => ({
    check_name: r.name,
    ok: r.ok,
    status: String(r.status),
    ms: r.ms
  }))).catch(() => {
  });
  const threshold = Math.max(1, Math.trunc(num(env.HEALTH_FAIL_THRESHOLD, 2)));
  for (const r of results) {
    const key = `health:${r.name}`;
    const prev = await db.getState(key) ?? { fails: 0, down: false };
    if (!r.ok) {
      const fails = prev.fails + 1;
      if (fails >= threshold && !prev.down) {
        await db.setState(key, { fails, down: true, since: (/* @__PURE__ */ new Date()).toISOString() });
        await notifyAdmins(env, `\u{1F534} <b>${esc(r.name)} is DOWN</b>
Status: ${esc(r.status)} (${r.ms} ms)`);
        await db.audit("bot", "health_down", { name: r.name, status: r.status });
        if (r.name === "Website") await enqueueChannel(env, db, `website-down:${Date.now()}`, {
          html: "\u{1F534} <b>AnixTV is temporarily unavailable</b>\n\nWe\u2019ll post an update when the website is back.",
          keyboard: channelSiteButton(env)
        });
      } else {
        await db.setState(key, { ...prev, fails });
      }
    } else {
      if (prev.down) {
        const mins = prev.since ? Math.round((Date.now() - Date.parse(prev.since)) / 6e4) : 0;
        await notifyAdmins(env, `\u{1F7E2} <b>${esc(r.name)} is back</b> (down about ${mins} min)`);
        await db.audit("bot", "health_recovered", { name: r.name });
        if (r.name === "Website") await enqueueChannel(env, db, `website-up:${prev.since || Date.now()}`, {
          html: "\u{1F7E2} <b>AnixTV is back online</b>\n\nThe website is responding again.",
          keyboard: channelSiteButton(env)
        });
      }
      if (prev.fails !== 0 || prev.down) await db.setState(key, { fails: 0, down: false });
    }
  }
  return results;
}
function formatHealth(rs) {
  return rs.map((r) => `${r.ok ? "\u{1F7E2}" : "\u{1F534}"} ${esc(r.name)}: ${esc(r.status)} (${r.ms} ms)${r.ok && r.ms >= 3e3 ? " \u{1F40C} slow" : ""}`).join("\n");
}

// src/jobs/releaseCards.ts
var isAnime = (item) => item.original_language === "ja" && (item.genre_ids ?? []).includes(16);
function boundedHtml2(value, budget) {
  let result = "";
  for (const character of (value ?? "").replace(/\s+/g, " ").trim()) {
    const encoded = esc(character);
    if (result.length + encoded.length > budget - 1) return result + "\u2026";
    result += encoded;
  }
  return result;
}
function buildReleaseCard(env, item, type, event) {
  const anime = isAnime(item);
  const category = anime ? type === "movie" ? "Anime movie" : "Anime series" : type === "movie" ? "Movie" : "TV series";
  const icon = event === "soon" ? "\u{1F5D3}\uFE0F" : event === "trending" ? "\u{1F525}" : anime ? "\u{1F338}" : type === "movie" ? "\u{1F3AC}" : "\u{1F4FA}";
  const heading = event === "soon" ? "COMING SOON" : event === "trending" ? "TRENDING" : anime ? "NEW ANIME" : type === "movie" ? "NEW MOVIE" : "NEW TV SERIES";
  const rawDate = type === "movie" ? item.release_date : item.first_air_date;
  const date = rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : "";
  const year = date ? ` (${date.slice(0, 4)})` : "";
  const rating = typeof item.vote_average === "number" && item.vote_average > 0 ? `${item.vote_average.toFixed(1)}/10` : "Not rated yet";
  const dateLabel = event === "soon" ? "Expected" : type === "movie" ? "Release date" : "First aired";
  const lines = [
    `${icon} <b>${heading}</b>`,
    "",
    `<b>${boundedHtml2(itemTitle(item), 200)}${year}</b>`,
    `\u{1F39E}\uFE0F ${category}`,
    `\u2B50 TMDB: ${rating}`,
    `\u{1F4C5} ${dateLabel}: ${date || "To be announced"}`,
    "",
    boundedHtml2(item.overview || "More details are available on AnixTV.", 420),
    "",
    "<i>Release information from TMDB.</i>"
  ];
  const site = new URL(env.SITE_URL);
  if (site.protocol !== "https:" && site.protocol !== "http:") throw new Error("Invalid SITE_URL");
  const link = new URL(`/${type === "movie" ? "movies" : "tv"}/${item.id}`, site).href;
  return {
    key: `${event}:${type}:${item.id}`,
    photo: posterUrl(item.poster_path, "w500") || null,
    html: lines.join("\n"),
    keyboard: {
      inline_keyboard: [[{ text: "\u{1F517} Open on AnixTV", url: link }]]
    }
  };
}

// src/jobs/releases.ts
var day = (offset) => new Date(Date.now() + offset * 864e5).toISOString().slice(0, 10);
var inDays = (n) => new Date(Date.now() + n * 864e5).toISOString();
var short = (s, n) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "\u2026" : t;
};
var ratingNote = (m) => m.vote_average ? ` \u2605${m.vote_average.toFixed(1)}` : "";
var QUEUE_KEY = "release_photo_outbox_v1";
var activeRun = null;
function runReleases(env, db, notify) {
  if (activeRun) return activeRun;
  const run = collectReleases(env, db, notify);
  activeRun = run;
  const clear = () => {
    if (activeRun === run) activeRun = null;
  };
  void run.then(clear, clear);
  return run;
}
async function deliverCards(env, db, pending, added) {
  const admins = [...new Set(list(env.ADMIN_CHAT_IDS))];
  let queue = pending.filter((card) => card.expiresAt > Date.now()).map((card) => ({
    ...card,
    remainingAdmins: card.remainingAdmins.filter((id) => admins.includes(id))
  }));
  for (const card of added) {
    if (!queue.some((entry) => entry.key === card.key)) {
      queue.push({ ...card, remainingAdmins: [...admins], expiresAt: Date.now() + 14 * 864e5 });
    }
  }
  queue = queue.filter((card) => card.remainingAdmins.length > 0);
  await db.setState(QUEUE_KEY, queue);
  for (const card of [...queue]) {
    for (const chatId of [...card.remainingAdmins]) {
      const delivered = await sendPhotoOrText(env, chatId, card.photo, card.html, card.keyboard);
      if (!delivered) {
        console.warn(`[releases] Delivery pending for ${card.key}`);
        continue;
      }
      card.remainingAdmins = card.remainingAdmins.filter((id) => id !== chatId);
      queue = queue.filter((entry) => entry.remainingAdmins.length > 0);
      await db.setState(QUEUE_KEY, queue);
    }
  }
}
async function collectReleases(env, db, notify) {
  const minPop = num(env.MIN_POPULARITY, 30);
  const minAnimePop = num(env.MIN_ANIME_POPULARITY, 0);
  const minRating = num(env.MIN_RATING, 0);
  const max = Math.min(20, Math.max(1, Math.floor(num(env.MAX_RELEASES_PER_RUN, 5))));
  const animeMax = Math.min(10, Math.max(1, Math.floor(num(env.MAX_ANIME_RELEASES_PER_RUN, 3))));
  const pending = notify ? await db.getState(QUEUE_KEY) ?? [] : [];
  const rows = [];
  const cards = /* @__PURE__ */ new Map();
  const seenMedia = /* @__PURE__ */ new Set();
  const recentMovie = { sort_by: "popularity.desc", "primary_release_date.gte": day(-3), "primary_release_date.lte": day(0) };
  const recentTv = { sort_by: "popularity.desc", "first_air_date.gte": day(-3), "first_air_date.lte": day(0) };
  const futureMovie = { sort_by: "popularity.desc", "primary_release_date.gte": day(1), "primary_release_date.lte": day(10) };
  const futureTv = { sort_by: "popularity.desc", "first_air_date.gte": day(1), "first_air_date.lte": day(10) };
  const anime = { with_genres: "16", with_original_language: "ja" };
  const [newMovies, newShows, soonMovies, soonShows, hot, newAnimeMovies, newAnimeShows, soonAnimeMovies, soonAnimeShows] = await Promise.all([
    tmdbList(env, "/discover/movie", recentMovie),
    tmdbList(env, "/discover/tv", recentTv),
    tmdbList(env, "/discover/movie", futureMovie),
    tmdbList(env, "/discover/tv", futureTv),
    trending(env, "all").catch(() => []),
    tmdbList(env, "/discover/movie", { ...recentMovie, ...anime }),
    tmdbList(env, "/discover/tv", { ...recentTv, ...anime }),
    tmdbList(env, "/discover/movie", { ...futureMovie, ...anime }),
    tmdbList(env, "/discover/tv", { ...futureTv, ...anime })
  ]);
  const pick = (xs, n, threshold = minPop) => xs.filter((x) => (x.popularity ?? 0) >= threshold && (x.vote_average ?? 0) >= minRating && x.poster_path).slice(0, n);
  const add = (items, type, event) => {
    for (const item of items) {
      const identity = `${type}:${item.id}`;
      if (seenMedia.has(identity)) continue;
      seenMedia.add(identity);
      const label = isAnime(item) ? "anime" : type === "movie" ? "movie" : "show";
      const prefix = event === "release" ? `New ${label}` : event === "soon" ? "Coming soon" : "Trending";
      const card = buildReleaseCard(env, item, type, event);
      const date = type === "movie" ? item.release_date : item.first_air_date;
      rows.push({
        kind: "release",
        title: `${prefix}: ${itemTitle(item)}${event === "soon" ? "" : ratingNote(item)}`,
        body: event === "soon" ? `${type === "movie" ? "Releases" : "Starts"} ${date || "soon"}. ${short(item.overview, 130)}`.trim() : short(item.overview, 160) || "New release information from TMDB.",
        image_url: item.poster_path || null,
        link: `/${type === "movie" ? "movies" : "tv"}/${item.id}`,
        media_id: item.id,
        media_type: type,
        dedupe_key: card.key,
        expires_at: inDays(event === "release" ? 30 : 14)
      });
      cards.set(card.key, card);
    }
  };
  add(pick(newMovies, max), "movie", "release");
  add(pick(newShows, Math.max(1, Math.floor(max / 2))), "tv", "release");
  add(pick(newAnimeMovies, animeMax, minAnimePop), "movie", "release");
  add(pick(newAnimeShows, animeMax, minAnimePop), "tv", "release");
  add(pick(soonMovies, 3), "movie", "soon");
  add(pick(soonShows, 2), "tv", "soon");
  add(pick(soonAnimeMovies, Math.min(2, animeMax), minAnimePop), "movie", "soon");
  add(pick(soonAnimeShows, Math.min(2, animeMax), minAnimePop), "tv", "soon");
  for (const item of pick(hot, 2)) {
    if (item.media_type !== "movie" && item.media_type !== "tv") continue;
    add([item], item.media_type, "trending");
  }
  const added = rows.length ? await db.insert("site_notifications", rows, "dedupe_key") : [];
  if (added.length) await db.audit("bot", "releases_added", { count: added.length });
  if (notify) {
    const newCards = added.map((row) => cards.get(row.dedupe_key)).filter((card) => !!card);
    await deliverCards(env, db, pending, newCards);
    for (const row of added) {
      const card = cards.get(row.dedupe_key);
      if (card) await enqueueChannel(env, db, `notification:${row.id}`, card, row.created_at);
    }
  }
  return added.map((row) => row.title);
}

// src/jobs/digest.ts
var DAY2 = 864e5;
var sinceIso = (msAgo) => new Date(Date.now() - msAgo).toISOString();
async function runDigest(env, db) {
  const since = sinceIso(DAY2);
  const soft = async (fn) => {
    try {
      return await fn();
    } catch {
      return null;
    }
  };
  const [users, newUsers, reviews24, pendingFeedback, banned, notifs, mutes, queue, scheduled] = await Promise.all([
    db.count("profiles"),
    db.count("profiles", `created_at=gt.${since}`),
    db.count("media_reviews", `created_at=gt.${since}`),
    soft(() => db.count("site_feedback", "status=eq.pending")),
    db.count("banned_users"),
    db.count("site_notifications"),
    soft(() => db.count("bot_mutes", `muted_until=gt.${encodeURIComponent((/* @__PURE__ */ new Date()).toISOString())}`)),
    soft(() => db.count("mod_review_queue", "status=eq.pending")),
    soft(() => db.count("bot_scheduled_notifications", "status=eq.pending"))
  ]);
  const health = await runHealth(env, db, false);
  const lines = [
    "\u{1F4CA} <b>Cineverse daily digest</b>",
    `${formatHealth(health)}`,
    "",
    `\u{1F464} Users: ${users} (+${newUsers} in 24h)`,
    `\u{1F4AC} Comments (24h): ${reviews24}`,
    `\u{1F4DD} Feedback waiting: ${pendingFeedback ?? "\u2014"}`,
    `\u{1F514} Notifications total: ${notifs}`,
    `\u{1F6AB} Banned: ${banned}` + (mutes !== null ? ` \xB7 \u{1F507} Muted now: ${mutes}` : "")
  ];
  if (queue !== null) lines.push(`\u{1F440} Review queue: ${queue} waiting`);
  if (scheduled !== null) lines.push(`\u23F0 Scheduled announcements: ${scheduled} pending`);
  return lines.join("\n");
}
async function runCleanup(db) {
  const now = (/* @__PURE__ */ new Date()).toISOString();
  const parts = [];
  const step = async (label, table, query) => {
    try {
      const gone = await db.remove(table, query);
      if (gone.length) parts.push(`${label}: ${gone.length}`);
    } catch {
    }
  };
  await step("expired notifications", "site_notifications", `expires_at=lte.${now}`);
  await step("old audit rows", "bot_audit_log", `created_at=lt.${sinceIso(90 * DAY2)}`);
  await step("old health history", "bot_health_history", `created_at=lt.${sinceIso(30 * DAY2)}`);
  await step("old processed updates", "bot_processed_updates", `processed_at=lt.${sinceIso(7 * DAY2)}`);
  await step(
    "old AI rate counters",
    "bot_state",
    `key=like.${encodeURIComponent("ai_rate:*")}&updated_at=lt.${sinceIso(7 * DAY2)}`
  );
  await step(
    "stale chat fallbacks",
    "bot_state",
    `key=like.${encodeURIComponent("chat:*")}&updated_at=lt.${sinceIso(30 * DAY2)}`
  );
  await step(
    "old channel delivery records",
    "bot_state",
    `key=like.${encodeURIComponent("channel_out:*")}&updated_at=lt.${sinceIso(14 * DAY2)}`
  );
  return parts.length ? `\u{1F9F9} Cleaned up \u2014 ${parts.join(", ")}.` : "\u{1F9F9} Nothing to clean up.";
}
async function runDueScheduled(env, db) {
  let due;
  try {
    due = await db.select(
      "bot_scheduled_notifications",
      `status=eq.pending&run_at=lte.${encodeURIComponent((/* @__PURE__ */ new Date()).toISOString())}&order=run_at.asc&limit=10`
    );
  } catch {
    return 0;
  }
  let sent = 0;
  for (const n of due) {
    const rows = await db.insert("site_notifications", {
      kind: n.kind,
      title: n.title,
      body: n.body,
      link: n.link
    });
    await db.update("bot_scheduled_notifications", `id=eq.${n.id}`, {
      status: "sent",
      sent_at: (/* @__PURE__ */ new Date()).toISOString()
    }).catch(() => {
    });
    await db.audit("bot", "scheduled_sent", { id: n.id, notification_id: rows[0]?.id });
    sent++;
  }
  if (sent) await notifyAdmins(env, `\u23F0 Published ${sent} scheduled announcement(s).`).catch(() => {
  });
  return sent;
}
var digestEnabled = (env) => bool(env.DIGEST_ENABLED, true);

// src/format.ts
var ratingText = (m) => m.vote_average ? `\u2605${Number(m.vote_average).toFixed(1)}${m.vote_count ? ` (${Number(m.vote_count).toLocaleString("en-US")} votes)` : ""}` : "no rating yet";
var genreText = (d) => (Array.isArray(d?.genres) ? d.genres.map((g) => g?.name).filter(Boolean) : []).join(", ");
var runtimeText = (type, d) => {
  if (type === "movie") return d?.runtime ? `${d.runtime} min` : "";
  const parts = [];
  if (d?.number_of_seasons) parts.push(`${d.number_of_seasons} season(s)`);
  if (d?.number_of_episodes) parts.push(`${d.number_of_episodes} episode(s)`);
  const ep = Array.isArray(d?.episode_run_time) && d.episode_run_time[0] ? `${d.episode_run_time[0]} min/ep` : "";
  return [...parts, ep].filter(Boolean).join(" \xB7 ");
};
function listLine(m, rank, typeHint) {
  const kind = typeHint === "tv" || m.media_type === "tv" ? "tv" : "movie";
  const link = kind === "tv" ? `/tv/${m.id}` : `/movies/${m.id}`;
  const prefix = rank ? `${rank}. ` : "\u2022 ";
  return `${prefix}<b>${esc(itemTitle(m))}</b> (${esc(itemYear(m) || "?")}) ${ratingText(m)} \u2014 ${esc(link)}`;
}
function formatTitleDetail(type, d) {
  const title = itemTitle(d ?? {});
  const year = itemYear(d ?? {});
  const lines = [];
  lines.push(`${type === "movie" ? "\u{1F3AC}" : "\u{1F4FA}"} <b>${esc(title)}</b>${year ? ` (${esc(year)})` : ""}`);
  const meta = [ratingText(d ?? {}), runtimeText(type, d), d?.status, d?.original_language ? `lang: ${String(d.original_language).toUpperCase()}` : ""].filter(Boolean).join(" \xB7 ");
  if (meta) lines.push(esc(meta));
  const genres = genreText(d);
  if (genres) lines.push(`Genres: ${esc(genres)}`);
  const overview = String(d?.overview ?? "").replace(/\s+/g, " ").trim();
  if (overview) lines.push(`
${esc(overview.length > 420 ? overview.slice(0, 419) + "\u2026" : overview)}`);
  const cast = Array.isArray(d?.credits?.cast) ? d.credits.cast.slice(0, 5) : [];
  if (cast.length) {
    lines.push(`
<b>Cast:</b> ${cast.map((c) => `${esc(c.name)}${c.character ? ` as ${esc(c.character)}` : ""}`).join(", ")}`);
  }
  const directors = Array.isArray(d?.credits?.crew) ? d.credits.crew.filter((c) => c?.job === "Director").slice(0, 3) : [];
  const creators = Array.isArray(d?.created_by) ? d.created_by.slice(0, 3) : [];
  const names = [...directors.map((c) => c.name), ...creators.map((c) => c.name)].filter(Boolean);
  if (names.length) lines.push(`<b>${type === "tv" ? "Created by" : "Directed by"}:</b> ${names.map(esc).join(", ")}`);
  const recs = Array.isArray(d?.recommendations?.results) ? d.recommendations.results.slice(0, 5) : [];
  if (recs.length) {
    lines.push(`
<b>You may also like:</b>
${recs.map((r) => listLine(r, void 0, type)).join("\n")}`);
  }
  const sitePath = type === "tv" ? `/tv/${d?.id}` : `/movies/${d?.id}`;
  const imdb = d?.external_ids?.imdb_id;
  lines.push(`
Site: ${esc(sitePath)} \xB7 TMDB id: ${esc(d?.id)}` + (imdb ? ` \xB7 <a href="https://www.imdb.com/title/${esc(imdb)}">IMDb</a>` : ""));
  if (d?.homepage) lines.push(`Homepage: ${esc(String(d.homepage).slice(0, 120))}`);
  lines.push(`<i>More: /credits ${type} ${d?.id} \xB7 /providers ${type} ${d?.id} \xB7 /similar ${type} ${d?.id}</i>`);
  return lines.join("\n");
}
function formatCredits(type, id, credits) {
  const cast = Array.isArray(credits?.cast) ? credits.cast.slice(0, 12) : [];
  const crew = Array.isArray(credits?.crew) ? credits.crew : [];
  const directors = crew.filter((c) => ["Director", "Creator", "Executive Producer"].includes(c?.job)).slice(0, 6);
  const lines = [`<b>Credits</b> (${esc(type)} ${id})`];
  if (cast.length) {
    lines.push("\n<b>Cast</b>\n" + cast.map((c, i) => `${i + 1}. ${esc(c.name)}${c.character ? ` \u2014 ${esc(c.character)}` : ""}`).join("\n"));
  }
  if (directors.length) {
    lines.push("\n<b>Directors / creators</b>\n" + directors.map((c) => `\u2022 ${esc(c.name)} (${esc(c.job)})`).join("\n"));
  }
  if (!cast.length && !directors.length) lines.push("\nNo credits found on TMDB.");
  return lines.join("\n");
}
function formatProviders(region, providers) {
  if (!providers) return `No streaming info for region <b>${esc(region)}</b> on TMDB for this title.`;
  const names = (key) => {
    const arr = Array.isArray(providers?.[key]) ? providers[key] : [];
    return [...new Set(arr.map((p) => p?.provider_name).filter(Boolean))];
  };
  const stream = names("flatrate");
  const rent = names("rent");
  const buy = names("buy");
  const lines = [`<b>Where to watch</b> (${esc(region)})`];
  if (stream.length) lines.push(`
<b>Stream:</b> ${stream.map(esc).join(", ")}`);
  if (rent.length) lines.push(`<b>Rent:</b> ${rent.map(esc).join(", ")}`);
  if (buy.length) lines.push(`<b>Buy:</b> ${buy.map(esc).join(", ")}`);
  if (providers?.link) lines.push(`
${esc(String(providers.link).slice(0, 160))}`);
  if (lines.length === 1) lines.push("\nNo providers listed for this region yet.");
  return lines.join("\n");
}
function formatSeason(s) {
  const eps = Array.isArray(s?.episodes) ? s.episodes : [];
  const lines = [`<b>${esc(s?.name || "Season")}</b>${s?.air_date ? ` (${esc(String(s.air_date).slice(0, 4))})` : ""} \u2014 ${eps.length} episode(s)`];
  for (const e of eps) {
    const bits = [e?.air_date, ratingText(e ?? {}), e?.runtime ? `${e.runtime} min` : ""].filter(Boolean).map(esc).join(" \xB7 ");
    lines.push(`
<b>${esc(e?.episode_number)}. ${esc(e?.name || "Untitled")}</b>${bits ? ` \u2014 ${bits}` : ""}`);
    const ov = String(e?.overview ?? "").replace(/\s+/g, " ").trim();
    if (ov) lines.push(esc(ov.length > 140 ? ov.slice(0, 139) + "\u2026" : ov));
  }
  return lines.join("\n");
}
function formatEpisode(e) {
  const lines = [`<b>${esc(e?.name || "Episode")}</b>`];
  const bits = [
    e?.season_number != null && e?.episode_number != null ? `S${e.season_number}E${e.episode_number}` : "",
    e?.air_date,
    ratingText(e ?? {}),
    e?.runtime ? `${e.runtime} min` : ""
  ].filter(Boolean).map(esc).join(" \xB7 ");
  if (bits) lines.push(bits);
  const ov = String(e?.overview ?? "").replace(/\s+/g, " ").trim();
  if (ov) lines.push(`
${esc(ov.length > 500 ? ov.slice(0, 499) + "\u2026" : ov)}`);
  return lines.join("\n");
}
function formatPerson(p) {
  const lines = [`<b>${esc(p?.name || "Unknown")}</b>`];
  const bits = [
    p?.birthday ? `born ${String(p.birthday).slice(0, 4)}` : "",
    p?.place_of_birth ? `from ${p.place_of_birth}` : "",
    p?.known_for_department || "",
    p?.popularity ? `popularity ${Number(p.popularity).toFixed(0)}` : ""
  ].filter(Boolean).map(esc).join(" \xB7 ");
  if (bits) lines.push(bits);
  const bio = String(p?.biography ?? "").replace(/\s+/g, " ").trim();
  if (bio) lines.push(`
${esc(bio.length > 550 ? bio.slice(0, 549) + "\u2026" : bio)}`);
  const credits = p?.combined_credits?.cast ?? p?.combined_credits?.crew ?? [];
  const top = [...credits].sort((a, b) => (b.vote_average ?? 0) * Math.log10((b.vote_count ?? 1) + 1) - (a.vote_average ?? 0) * Math.log10((a.vote_count ?? 1) + 1)).slice(0, 8);
  if (top.length) {
    lines.push("\n<b>Best-known works</b>\n" + top.map((c) => listLine(
      c,
      void 0,
      c.media_type === "tv" ? "tv" : "movie"
    )).join("\n"));
  }
  if (p?.id) lines.push(`
TMDB person id: ${esc(p.id)}`);
  return lines.join("\n");
}

// src/moderation.ts
var DEFAULT_BANNED_WORDS = [
  "fuck",
  "fucking",
  "fucker",
  "fuckers",
  "motherfucker",
  "shit",
  "shitty",
  "bitch",
  "bitches",
  "bastard",
  "asshole",
  "assholes",
  "dickhead",
  "cunt",
  "slut",
  "whore",
  "nigger",
  "nigga",
  "faggot",
  "retard",
  "retarded"
];
var DEFAULT_ALLOWED_DOMAINS = [
  "youtube.com",
  "youtu.be",
  "imdb.com",
  "themoviedb.org",
  "tmdb.org",
  "tenor.com",
  "giphy.com",
  "imgur.com",
  "wikipedia.org",
  "myanimelist.net",
  "anilist.co",
  "letterboxd.com",
  "rottentomatoes.com",
  "supabase.co",
  "pages.dev"
];
var LEET = { "@": "a", $: "s", "0": "o", "1": "i", "3": "e", "4": "a", "7": "t", "!": "i", "5": "s" };
var collapse = (s) => s.toLowerCase().replace(/(.)\1+/g, "$1");
function forms(text) {
  const s = [...text.toLowerCase()].map((c) => LEET[c] ?? c).join("").replace(/(.)\1+/g, "$1");
  const a = " " + s.replace(/[^a-z]+/g, " ") + " ";
  const joined = s.replace(/[._*\-]+/g, "").replace(/[^a-z]+/g, " ");
  const b = " " + joined.replace(/\b([a-z]) (?=[a-z]\b)/g, "$1") + " ";
  return [a, b];
}
function hasProfanity(text, banned) {
  const [a, b] = forms(text);
  return banned.some((w) => {
    const needle = " " + collapse(w) + " ";
    return a.includes(needle) || b.includes(needle);
  });
}
var SCHEME_RE = /(?:https?:\/\/|www\.)([a-z0-9.-]+)/gi;
var BARE_RE = /\b((?:[a-z0-9-]+\.)+(?:com|net|org|io|gg|ly|xyz|top|tk|ru|cc|me|co|info|biz|link|click|club|site|online|shop|live|app|to|ml|ga|cf|gq|icu|vip|fun))\b/gi;
function hostsIn(text) {
  const out = [];
  for (const re of [SCHEME_RE, BARE_RE]) {
    for (const m of text.matchAll(re)) {
      out.push(m[1].toLowerCase().replace(/^www\./, "").replace(/\.+$/, ""));
    }
  }
  return out;
}
function hasBadLink(text, allowed) {
  return hostsIn(text).some((h) => !allowed.some((d) => h === d || h.endsWith("." + d)));
}
var norm = (t) => t.toLowerCase().replace(/[^a-z0-9]+/g, "");
function ladder(n) {
  const mins = n >= 7 ? 1440 : n >= 5 ? 30 : n >= 3 ? 5 : 0;
  const severity = n >= 7 ? "high" : n >= 3 ? "medium" : "low";
  return { mins, severity };
}
var FLOOD_LIMIT = 5;
var FLOOD_WINDOW_MS = 1e4;
var REPEAT_WINDOW_MS = 6e4;
var REPEAT_LIMIT = 2;
var humanMins = (m) => m >= 60 ? `${m / 60} hour(s)` : `${m} minutes`;
var ALLOW = { action: "allow", kind: null, reason: "", score: 0 };
var SCAM_PHRASES = [
  "double your money",
  "free crypto",
  "free money",
  "claim your prize",
  "you have won",
  "you won a",
  "send bitcoin",
  "send btc",
  "investment opportunity",
  "earn money fast",
  "cash app me",
  "telegram.me/",
  "wa.me/",
  "t.me/+",
  "join my channel to earn",
  "100% profit",
  "guaranteed profit",
  "work from home and earn"
];
var SCAM_RE = /\b(bitcoin|btc|crypto|usdt)\b[^.\n]{0,40}\b(free|double|profit|earn|giveaway|airdrop)\b/i;
function judgeV2(text, cfg) {
  const t = text ?? "";
  if (hasProfanity(t, cfg.banned)) return { action: "remove", kind: "profanity", reason: "inappropriate language", score: 90 };
  if (hasBadLink(t, cfg.allowed)) return { action: "remove", kind: "spam_link", reason: "a link that is not allowed", score: 85 };
  const low = t.toLowerCase();
  if (SCAM_PHRASES.some((p) => low.includes(p)) || SCAM_RE.test(t)) {
    return { action: "remove", kind: "scam", reason: "scam/phishing message", score: 80 };
  }
  const letters = t.replace(/[^A-Za-z]/g, "");
  if (letters.length >= 20) {
    const upper = letters.replace(/[^A-Z]/g, "").length;
    if (upper / letters.length > 0.75) {
      return { action: "review", kind: "caps_shouting", reason: "all-caps shouting", score: 40 };
    }
  }
  const emoji = [...t.matchAll(/\p{Extended_Pictographic}/gu)].length;
  if (emoji > 12) return { action: "review", kind: "emoji_flood", reason: "emoji flood", score: 40 };
  if (/(.)\1{11,}/is.test(t)) return { action: "review", kind: "repeat_chars", reason: "repeated characters", score: 45 };
  return ALLOW;
}
function findSpamWindow(rows) {
  const out = /* @__PURE__ */ new Map();
  const byUser = /* @__PURE__ */ new Map();
  for (const r of rows) {
    const list2 = byUser.get(r.user_id) ?? [];
    list2.push(r);
    byUser.set(r.user_id, list2);
  }
  for (const posts of byUser.values()) {
    const sorted = [...posts].sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at));
    let lo = 0;
    for (let hi = 0; hi < sorted.length; hi++) {
      while (Date.parse(sorted[hi].created_at) - Date.parse(sorted[lo].created_at) > FLOOD_WINDOW_MS) lo++;
      if (hi - lo >= FLOOD_LIMIT && !out.has(sorted[hi].id)) out.set(sorted[hi].id, "comment flooding");
    }
    const seen = /* @__PURE__ */ new Map();
    for (const p of sorted) {
      const k = norm(p.content ?? "");
      if (!k) continue;
      const ts = [...seen.get(k) ?? [], Date.parse(p.created_at)];
      while (ts.length && Date.parse(p.created_at) - ts[0] > REPEAT_WINDOW_MS) ts.shift();
      seen.set(k, ts);
      if (ts.length > REPEAT_LIMIT && !out.has(p.id)) out.set(p.id, "repeated comment");
    }
  }
  return out;
}

// src/commands.ts
var COMMANDS = [
  ["connectchannel", "Connect a channel: /connectchannel then forward a post"],
  ["channel", "Show the connected public broadcast channel"],
  ["disconnectchannel", "Stop posting to the public channel"],
  ["status", "Site health and quick numbers"],
  ["stats", "Users, comments, notifications"],
  ["health", "Check website, Supabase and TMDB now"],
  ["ping", "Is the bot awake? (reply time)"],
  ["uptime", "Uptime % per service from health history"],
  ["announce", "Send a site announcement: Title | Message | /link"],
  ["update", "Post a site update: Title | Message | /link"],
  ["schedule", "Schedule it: /schedule +2h Title | Message | /link"],
  ["scheduled", "List scheduled announcements"],
  ["unschedule", "Cancel a scheduled announcement by id"],
  ["notifications", "Latest notifications with ids"],
  ["delnotif", "Delete a notification by id"],
  ["releases", "Check new releases now and send poster alerts"],
  ["trending", "TMDB trending this week: /trending movie|tv|all"],
  ["search", "Search TMDB: /search movie name"],
  ["find", "Search EVERYTHING (users, movies, comments, bell, feedback)"],
  ["movie", "Full movie details: /movie <tmdb id or title>"],
  ["show", "Full TV show details: /show <tmdb id or title>"],
  ["person", "Actor/director info + best works: /person name"],
  ["episodes", "Season episode list: /episodes <tv id> <season>"],
  ["episode", "One episode: /episode <tv id> <season> <episode>"],
  ["similar", "Recommendations: /similar movie|tv <id or title>"],
  ["credits", "Cast & directors: /credits movie|tv <id or title>"],
  ["providers", "Where to stream (IN): /providers movie|tv <id or title>"],
  ["top", "Top rated: /top movie|tv"],
  ["popular", "Popular now: /popular movie|tv"],
  ["upcoming", "Coming soon / on-air: /upcoming movie|tv"],
  ["searchcomments", "Search comment text: /searchcomments words"],
  ["comments", "Latest comments with ids"],
  ["delcomment", "Delete a comment by id"],
  ["queue", "Comments held for human review (soft signals)"],
  ["keep", "Approve a queued comment and restore it: /keep queue_id"],
  ["dropq", "Reject a queued comment (and delete the original)"],
  ["user", "Look up a user by email, username or id"],
  ["ban", "Ban a user id from commenting"],
  ["unban", "Remove a ban"],
  ["banned", "List banned users"],
  ["mute", "Mute a user: /mute user_id minutes [reason]"],
  ["unmute", "Remove a mute"],
  ["muted", "List currently muted users"],
  ["warn", "Add a strike: /warn user_id [reason]"],
  ["clearstrikes", "Reset a user's strikes to zero"],
  ["strikes", "Users with the most strikes"],
  ["feedback", "Feedback waiting for approval (or: /feedback approved)"],
  ["approve", "Show a feedback on the site by id"],
  ["reject", "Delete a feedback (and its picture) by id"],
  ["digest", "Send today's digest now"],
  ["cleanup", "Delete expired notifications and old logs"],
  ["audit", "Recent bot audit-log entries: /audit [n]"],
  ["backup", "Counts export (CSV-style) for a quick snapshot"],
  ["help", "Show this list"]
];
var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var ago = (iso) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 6e4));
  return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};
function helpText() {
  return "<b>Cineverse Bot</b> (v2)\n" + COMMANDS.map(([c, d]) => `/${c} - ${esc(d)}`).join("\n");
}
function parseNotice(args) {
  const parts = args.split("|").map((s) => s.trim());
  if (!parts[0]) return null;
  const link = parts[2] ? parts[2] : null;
  return { title: parts[0], body: parts[1] ?? "", link };
}
function parseWhen(s) {
  const rel = s.trim().match(/^\+(\d+)(m|h|d)$/i);
  if (rel) {
    const n = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const ms = unit === "m" ? n * 6e4 : unit === "h" ? n * 36e5 : n * 864e5;
    return new Date(Date.now() + ms);
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}
async function addStrike(db, userId, reason) {
  const cur = await db.select("user_strikes", `user_id=eq.${encodeURIComponent(userId)}&select=strikes`);
  const strikes = (cur[0]?.strikes ?? 0) + 1;
  const base = { user_id: userId, strikes, last_reason: reason, updated_at: (/* @__PURE__ */ new Date()).toISOString() };
  await db.upsert("user_strikes", { ...base, last_violated_at: (/* @__PURE__ */ new Date()).toISOString() }, "user_id").catch(() => db.upsert("user_strikes", base, "user_id"));
  return strikes;
}
var NEEDS_002 = "This needs sql/002_advanced.sql \u2014 run it in Supabase SQL Editor, then redeploy.";
function parseTyped(args) {
  const m = args.trim().match(/^(movie|tv|show)\s+([\s\S]+)$/i);
  if (!m) return null;
  return { type: m[1].toLowerCase() === "movie" ? "movie" : "tv", rest: m[2].trim() };
}
var ilikeSafe = (s) => s.replace(/[%_*(),]/g, " ").replace(/\s+/g, " ").trim();
var replyText = (r) => typeof r === "string" ? r : r.text;
async function handleCommand(env, db, actor, cmd, args) {
  switch (cmd) {
    case "connectchannel": {
      const ownerId = actor.replace(/^telegram:/, "");
      if (!args.trim()) {
        await beginChannelSetup(env, db, ownerId);
        return "Forward one post from your channel to this private bot chat within an hour. The bot must be an admin with Post Messages permission.";
      }
      const channel = await connectChannel(env, db, ownerId, args.trim());
      await drainChannelOutbox(env, db);
      return `\u2705 Connected <b>${esc(channel.title)}</b>. Public updates go there; admin commands stay private.`;
    }
    case "channel": {
      const channel = await getChannel(db);
      return channel ? `\u{1F4E3} <b>${esc(channel.title)}</b>
Channel ID: <code>${esc(channel.chatId)}</code>
Release posters, published site updates, website status changes and a daily uptime summary.
/disconnectchannel stops posting.` : "No channel connected. Forward any post from your channel to this private bot chat. The bot must be an admin with Post Messages permission.";
    }
    case "disconnectchannel":
      await disconnectChannel(env, db, actor.replace(/^telegram:/, ""));
      return "\u2705 Channel posting stopped.";
    case "start":
    case "help":
      return helpText();
    case "ping":
      return `\u{1F3D3} pong \u2014 ${(/* @__PURE__ */ new Date()).toISOString().slice(11, 19)} UTC`;
    case "health": {
      return "<b>Health</b>\n" + formatHealth(await runHealth(env, db, false));
    }
    case "uptime": {
      try {
        const rows = await db.select(
          "bot_health_history",
          "select=check_name,ok&order=id.desc&limit=500"
        );
        if (!rows.length) return "No health history yet \u2014 it fills in after the next scheduled checks (sql/002).";
        const s = summariseUptime(rows);
        return "<b>Uptime (recent history)</b>\n" + s.map((x) => `${x.pct >= 99 ? "\u{1F7E2}" : "\u{1F7E1}"} ${esc(x.name)}: ${x.pct}% (${x.total} checks)`).join("\n");
      } catch {
        return `Uptime history is unavailable. ${NEEDS_002}`;
      }
    }
    case "status": {
      const [h, users, comments24, notifs] = await Promise.all([
        runHealth(env, db, false),
        db.count("profiles"),
        db.count("media_reviews", `created_at=gt.${new Date(Date.now() - 864e5).toISOString()}`),
        db.count("site_notifications")
      ]);
      return `<b>Status</b>
${formatHealth(h)}

\u{1F464} Users: ${users}
\u{1F4AC} Comments (24h): ${comments24}
\u{1F514} Notifications: ${notifs}`;
    }
    case "stats": {
      const since = new Date(Date.now() - 864e5).toISOString();
      const [users, newUsers, reviews, reviews24, notifs, banned] = await Promise.all([
        db.count("profiles"),
        db.count("profiles", `created_at=gt.${since}`),
        db.count("media_reviews"),
        db.count("media_reviews", `created_at=gt.${since}`),
        db.count("site_notifications"),
        db.count("banned_users")
      ]);
      const [fav, wl, hist] = await Promise.all([db.count("favorites"), db.count("watchlist"), db.count("watch_history")]);
      return `<b>Stats</b>
\u{1F464} Users: ${users} (+${newUsers} in 24h)
\u{1F4AC} Comments: ${reviews} (+${reviews24} in 24h)
\u2764\uFE0F Favorites: ${fav}
\u{1F516} Watchlist items: ${wl}
\u{1F558} History rows: ${hist}
\u{1F514} Notifications: ${notifs}
\u{1F6AB} Banned: ${banned}`;
    }
    case "announce":
    case "update": {
      const n = parseNotice(args);
      if (!n) return `Usage: <code>/${cmd} Title | Message | /optional-link</code>`;
      const rows = await db.insert("site_notifications", {
        kind: cmd === "update" ? "update" : "announcement",
        title: n.title,
        body: n.body || null,
        link: n.link
      });
      await db.audit(actor, cmd, { id: rows[0]?.id, title: n.title });
      return `\u2705 Published (id ${rows[0]?.id}). It shows in the site bell now.`;
    }
    case "schedule": {
      const sp = args.trim().indexOf(" ");
      const whenRaw = sp > 0 ? args.trim().slice(0, sp) : "";
      const rest = sp > 0 ? args.trim().slice(sp + 1) : "";
      const when = parseWhen(whenRaw);
      const n = parseNotice(rest);
      if (!when || !n) return "Usage: <code>/schedule +2h Title | Message | /link</code> (also +30m, +1d, or 2026-01-01T20:00:00Z)";
      if (when.getTime() <= Date.now()) return "That time is in the past.";
      try {
        const rows = await db.insert("bot_scheduled_notifications", {
          kind: "announcement",
          title: n.title,
          body: n.body || null,
          link: n.link,
          run_at: when.toISOString(),
          created_by: actor
        });
        await db.audit(actor, "schedule", { id: rows[0]?.id, run_at: when.toISOString() });
        return `\u23F0 Scheduled #${rows[0]?.id} for ${esc(when.toISOString().replace("T", " ").slice(0, 16))} UTC.`;
      } catch {
        return NEEDS_002;
      }
    }
    case "scheduled": {
      try {
        const rows = await db.select(
          "bot_scheduled_notifications",
          "status=eq.pending&order=run_at.asc&limit=10&select=id,title,run_at"
        );
        return rows.length ? "<b>Scheduled</b>\n" + rows.map((r) => `#${r.id} ${esc(r.title)} \u2014 ${esc(r.run_at.replace("T", " ").slice(0, 16))} UTC`).join("\n") : "Nothing scheduled.";
      } catch {
        return NEEDS_002;
      }
    }
    case "unschedule": {
      const id = Number(args);
      if (!Number.isInteger(id)) return "Usage: <code>/unschedule 12</code>";
      try {
        const gone = await db.update("bot_scheduled_notifications", `id=eq.${id}&status=eq.pending`, { status: "cancelled" });
        await db.audit(actor, "unschedule", { id });
        return gone.length ? `\u2705 Cancelled scheduled #${id}.` : `No pending scheduled #${id}.`;
      } catch {
        return NEEDS_002;
      }
    }
    case "notifications": {
      const rows = await db.select(
        "site_notifications",
        "select=id,kind,title,created_at&order=created_at.desc&limit=8"
      );
      return rows.length ? "<b>Latest notifications</b>\n" + rows.map((r) => `#${r.id} [${r.kind}] ${esc(r.title)} (${ago(r.created_at)})`).join("\n") : "No notifications yet.";
    }
    case "delnotif": {
      const id = Number(args);
      if (!Number.isInteger(id)) return "Usage: <code>/delnotif 12</code>";
      const gone = await db.remove("site_notifications", `id=eq.${id}`);
      await db.audit(actor, "delnotif", { id });
      return gone.length ? `\u{1F5D1} Deleted notification #${id}.` : `No notification #${id}.`;
    }
    case "releases": {
      const added = await runReleases(env, db, true);
      return added.length ? `\u2705 Added ${added.length} new title notification(s). Poster alerts are sent separately.` : "No new titles to announce. Any pending poster alerts were retried.";
    }
    case "trending": {
      const kindArg = args.trim().toLowerCase();
      const kind = kindArg === "movie" || kindArg === "tv" ? kindArg : "all";
      const items = await trending(env, kind);
      if (!items.length) return "TMDB returned no trending items.";
      return `<b>Trending (${esc(kind)}, this week)</b>
` + items.slice(0, 8).map((m) => `\u2022 ${esc(itemTitle(m))} (${esc(itemYear(m) || "?")})${m.vote_average ? ` \u2605${m.vote_average.toFixed(1)}` : ""} \u2014 ${esc(m.media_type === "tv" ? `/tv/${m.id}` : `/movies/${m.id}`)}`).join("\n");
    }
    case "search": {
      const q = args.trim();
      if (!q) return "Usage: <code>/search Dune</code> \u2014 for full details use <code>/movie</code>, <code>/show</code>, or <code>/find</code> (searches everything).";
      const items = await searchMedia(env, q);
      if (!items.length) return `No TMDB results for \u201C${esc(q)}\u201D.`;
      return `<b>Results for ${esc(q)}</b>
` + items.map((m) => {
        const type = m.media_type === "tv" ? "tv" : "movie";
        return `${listLine(m, void 0, type)} [${type === "tv" ? "show" : "movie"}]
  ${esc((m.overview ?? "").slice(0, 140))}`;
      }).join("\n") + `

<i>Full details: /movie &lt;id&gt; \xB7 /show &lt;id&gt; \xB7 /person &lt;actor&gt;</i>`;
    }
    case "movie":
    case "show":
    case "info": {
      const type = cmd === "show" ? "tv" : cmd === "movie" ? "movie" : "movie";
      const rest = cmd === "info" && parseTyped(args) ? parseTyped(args).rest : args;
      const effType = cmd === "info" && parseTyped(args) ? parseTyped(args).type : type;
      if (!rest.trim()) return `Usage: <code>/${cmd} ${effType === "tv" ? "show" : "movie"} name</code> or <code>/${cmd} 693134</code> (TMDB id)`;
      const id = await resolveTitleId(env, effType, rest);
      if (!id) return `No ${effType} found for \u201C${esc(rest)}\u201D. Try /search ${esc(rest)} first.`;
      const d = await titleDetails(env, effType, id);
      return { text: formatTitleDetail(effType, d), photo: posterUrl(d?.poster_path, "w500") || null };
    }
    case "poster": {
      const typed = parseTyped(args);
      if (!typed) return "Usage: <code>/poster movie|tv &lt;id or title&gt;</code>";
      const id = await resolveTitleId(env, typed.type, typed.rest);
      if (!id) return `Nothing found for \u201C${esc(typed.rest)}\u201D.`;
      const d = await titleDetails(env, typed.type, id);
      const photo = posterUrl(d?.poster_path, "w780") || null;
      return photo ? { text: formatTitleDetail(typed.type, d), photo } : `No poster on TMDB for \u201C${esc(d?.title ?? d?.name ?? typed.rest)}\u201D.`;
    }
    case "person": {
      const q = args.trim();
      if (!q) return "Usage: <code>/person Timothee Chalamet</code> or <code>/person 1190668</code> (TMDB person id)";
      let person;
      if (/^\d+$/.test(q)) {
        person = await personDetails(env, Number(q));
      } else {
        const found = await personSearch(env, q);
        if (!found.length) return `No person found for \u201C${esc(q)}\u201D.`;
        person = await personDetails(env, found[0].id);
      }
      return { text: formatPerson(person), photo: posterUrl(person?.profile_path, "w500") || null };
    }
    case "episodes": {
      const [tvRaw, seasonRaw] = args.trim().split(/\s+/);
      const tvId = Number(tvRaw);
      const season = Number(seasonRaw);
      if (!Number.isInteger(tvId) || !Number.isInteger(season) || season < 0) {
        return "Usage: <code>/episodes &lt;tv id&gt; &lt;season number&gt;</code> \u2014 e.g. <code>/episodes 1399 1</code>";
      }
      const s = await seasonDetails(env, tvId, season);
      return { text: formatSeason(s), photo: posterUrl(s?.poster_path, "w500") || null };
    }
    case "episode": {
      const [tvRaw, seasonRaw, epRaw] = args.trim().split(/\s+/);
      const tvId = Number(tvRaw);
      const season = Number(seasonRaw);
      const ep = Number(epRaw);
      if (!Number.isInteger(tvId) || !Number.isInteger(season) || !Number.isInteger(ep) || ep < 1) {
        return "Usage: <code>/episode &lt;tv id&gt; &lt;season&gt; &lt;episode&gt;</code> \u2014 e.g. <code>/episode 1399 1 1</code>";
      }
      const e = await episodeDetails(env, tvId, season, ep);
      return { text: formatEpisode(e), photo: posterUrl(e?.still_path, "w500") || null };
    }
    case "similar": {
      const typed = parseTyped(args);
      if (!typed) return "Usage: <code>/similar movie|tv &lt;id or title&gt;</code>";
      const id = await resolveTitleId(env, typed.type, typed.rest);
      if (!id) return `Nothing found for \u201C${esc(typed.rest)}\u201D.`;
      const items = await titleRecommendations(env, typed.type, id);
      return items.length ? `<b>Recommendations</b> (${esc(typed.type)} ${id})
` + items.slice(0, 8).map((m, i) => listLine(m, i + 1, typed.type)).join("\n") : "TMDB has no recommendations for this title yet.";
    }
    case "credits": {
      const typed = parseTyped(args);
      if (!typed) return "Usage: <code>/credits movie|tv &lt;id or title&gt;</code>";
      const id = await resolveTitleId(env, typed.type, typed.rest);
      if (!id) return `Nothing found for \u201C${esc(typed.rest)}\u201D.`;
      const credits = await titleCredits(env, typed.type, id);
      return formatCredits(typed.type, id, credits);
    }
    case "providers": {
      const typed = parseTyped(args);
      if (!typed) return "Usage: <code>/providers movie|tv &lt;id or title&gt;</code>";
      const id = await resolveTitleId(env, typed.type, typed.rest);
      if (!id) return `Nothing found for \u201C${esc(typed.rest)}\u201D.`;
      const region = (env.TMDB_REGION?.trim() || "IN").toUpperCase();
      const providers = await watchProviders(env, typed.type, id);
      return formatProviders(region, providers);
    }
    case "top":
    case "popular":
    case "upcoming": {
      const kindArg = args.trim().toLowerCase();
      const type = kindArg === "tv" || kindArg === "show" ? "tv" : "movie";
      const items = cmd === "top" ? await topRated(env, type) : cmd === "popular" ? await popularList(env, type) : await upcomingList(env, type);
      const label = cmd === "top" ? "Top rated" : cmd === "popular" ? "Popular" : type === "movie" ? "Upcoming movies" : "On air now (TV)";
      return `<b>${esc(label)} \u2014 ${type === "tv" ? "shows" : "movies"}</b>
` + items.slice(0, 8).map((m, i) => listLine(m, i + 1, type)).join("\n");
    }
    case "find": {
      const q = args.trim();
      if (!q) return "Usage: <code>/find anything</code> \u2014 searches users, TMDB movies/shows, comments, notifications and feedback at once.";
      const safe = ilikeSafe(q);
      const enc = encodeURIComponent(safe);
      const sections = [`<b>Everything for \u201C${esc(q)}\u201D</b>`];
      try {
        const items = await searchMedia(env, q);
        if (items.length) {
          sections.push(`
\u{1F3AC} <b>Movies / shows (TMDB)</b>
` + items.slice(0, 3).map((m) => listLine(m, void 0, m.media_type === "tv" ? "tv" : "movie")).join("\n") + `
<i>/movie or /show a TMDB id for full details</i>`);
        }
      } catch {
      }
      try {
        const filter = UUID.test(q) ? `id=eq.${q}` : q.includes("@") ? `email=ilike.${encodeURIComponent(q)}` : `username=ilike.*${enc}*`;
        const byUniqueness = await db.select(
          "profiles",
          `${filter}&select=id,username,name&limit=3`
        );
        const merged = new Map(byUniqueness.map((p) => [p.id, p]));
        if (safe && !UUID.test(q) && !q.includes("@")) {
          const byName = await db.select(
            "profiles",
            `name=ilike.*${enc}*&select=id,username,name&limit=3`
          ).catch(() => []);
          for (const p of byName) merged.set(p.id, p);
        }
        const users = [...merged.values()].slice(0, 3);
        if (users.length) {
          sections.push(`
\u{1F464} <b>Users</b> \u2014 /user for full profile
` + users.map((p) => `\u2022 ${esc(p.name || p.username)} (<code>${esc(p.id)}</code>) @${esc(p.username ?? "")}`).join("\n"));
        }
      } catch {
      }
      if (safe) {
        try {
          const rows = await db.select(
            "media_reviews",
            `content=ilike.*${enc}*&select=id,user_name,content,created_at&order=id.desc&limit=5`
          );
          if (rows.length) {
            sections.push(`
\u{1F4AC} <b>Comments</b>
` + rows.map((r) => `#${r.id} ${esc(r.user_name)} (${ago(r.created_at)}): ${esc((r.content ?? "").slice(0, 90))}`).join("\n"));
          }
        } catch {
        }
        try {
          const rows = await db.select(
            "site_notifications",
            `or=(title.ilike.*${enc}*,body.ilike.*${enc}*)&select=id,kind,title&order=id.desc&limit=5`
          );
          if (rows.length) {
            sections.push(`
\u{1F514} <b>Notifications</b>
` + rows.map((r) => `#${r.id} [${esc(r.kind)}] ${esc(r.title)}`).join("\n"));
          }
        } catch {
        }
        try {
          const rows = await db.select(
            "site_feedback",
            `message=ilike.*${enc}*&select=id,user_name,rating,message,status,created_at&order=id.desc&limit=5`
          );
          const full = rows.map((f) => ({ ...f, user_id: "", image_url: null }));
          if (full.length) {
            sections.push(`
\u{1F4DD} <b>Feedback</b>
` + full.map((f) => `#${f.id} ${stars(f.rating)} ${esc(f.user_name)} [${esc(f.status)}]: ${esc((f.message ?? "").slice(0, 90))}`).join("\n"));
          }
        } catch {
        }
      }
      return sections.length > 1 ? sections.join("\n") : `Nothing found anywhere for \u201C${esc(q)}\u201D.
Try <code>/search ${esc(q)}</code> (TMDB only) or check the spelling.`;
    }
    case "searchcomments": {
      const q = ilikeSafe(args.trim());
      if (!q) return "Usage: <code>/searchcomments words from a comment</code>";
      const enc = encodeURIComponent(q);
      const [rows, total] = await Promise.all([
        db.select(
          "media_reviews",
          `content=ilike.*${enc}*&select=id,user_name,content,created_at,media_type,media_id&order=id.desc&limit=10`
        ),
        db.count("media_reviews", `content=ilike.*${enc}*`).catch(() => null)
      ]);
      if (!rows.length) return `No comments containing \u201C${esc(q)}\u201D.`;
      return `<b>Comments matching \u201C${esc(q)}\u201D</b>${total !== null ? ` (${total} total)` : ""}
` + rows.map((r) => `#${r.id} ${esc(r.user_name)} (${ago(r.created_at)})${r.media_type ? ` on ${esc(r.media_type)} ${esc(r.media_id)}` : ""}: ${esc((r.content ?? "").slice(0, 120))}`).join("\n");
    }
    case "comments": {
      const n = Math.min(Math.max(Number(args) || 8, 1), 20);
      const rows = await db.select(
        "media_reviews",
        `select=id,user_name,user_id,content,created_at&order=id.desc&limit=${n}`
      );
      return rows.length ? "<b>Latest comments</b>\n" + rows.map((r) => `#${r.id} ${esc(r.user_name)} (${ago(r.created_at)}): ${esc((r.content ?? "").slice(0, 80))}`).join("\n") : "No comments.";
    }
    case "delcomment": {
      const id = Number(args);
      if (!Number.isInteger(id)) return "Usage: <code>/delcomment 123</code>";
      const gone = await db.remove("media_reviews", `id=eq.${id}`);
      await db.audit(actor, "delcomment", { id });
      return gone.length ? `\u{1F5D1} Deleted comment #${id}.` : `No comment #${id}.`;
    }
    case "queue": {
      try {
        const rows = await db.select(
          "mod_review_queue",
          "status=eq.pending&order=id.desc&limit=10&select=id,user_name,reason,content,created_at"
        );
        return rows.length ? "<b>Held for review</b> (the comments are still live on the site)\n" + rows.map((r) => `#${r.id} ${esc(r.user_name)} [${esc(r.reason)}] (${ago(r.created_at)}): ${esc((r.content ?? "").slice(0, 80))}`).join("\n") + "\n\n<code>/keep QUEUE_ID</code> restores/trusts it \xB7 <code>/dropq QUEUE_ID</code> deletes it" : "Review queue is empty.";
      } catch {
        return NEEDS_002;
      }
    }
    case "keep":
    case "dropq": {
      const id = Number(args);
      if (!Number.isInteger(id)) return `Usage: <code>/${cmd} 12</code>`;
      try {
        const rows = await db.update(
          "mod_review_queue",
          `id=eq.${id}&status=eq.pending`,
          { status: cmd === "keep" ? "approved" : "rejected", decided_by: actor, decided_at: (/* @__PURE__ */ new Date()).toISOString() }
        );
        if (!rows.length) return `No pending queue item #${id}.`;
        const q = rows[0];
        if (cmd === "dropq") {
          if (q.comment_id) await db.remove("media_reviews", `id=eq.${q.comment_id}`).catch(() => []);
          await db.audit(actor, "queue_drop", { id, comment_id: q.comment_id });
          return `\u{1F5D1} Dropped queued #${id} and deleted the original comment.`;
        }
        await db.audit(actor, "queue_keep", { id, comment_id: q.comment_id });
        return `\u2705 Kept queued #${id}. The comment stays on the site${q.comment_id ? ` (#${q.comment_id})` : ""}.`;
      } catch {
        return NEEDS_002;
      }
    }
    case "user": {
      const q = args.trim();
      if (!q) return "Usage: <code>/user email, username or id</code>";
      const filter = UUID.test(q) ? `id=eq.${q}` : q.includes("@") ? `email=ilike.${encodeURIComponent(q)}` : `username=ilike.${encodeURIComponent(q)}`;
      const ps = await db.select("profiles", `${filter}&limit=3`);
      if (!ps.length) return "No user found.";
      const out = [];
      for (const p of ps) {
        const safeCount = (t) => db.count(t, `user_id=eq.${p.id}`).catch(() => null);
        const [reviews, strikes, ban, favs, wl, hist, feedbacks, recent, mute] = await Promise.all([
          db.count("media_reviews", `user_id=eq.${p.id}`),
          db.select("user_strikes", `user_id=eq.${p.id}&select=strikes,last_reason`),
          db.select("banned_users", `user_id=eq.${p.id}&select=reason,banned_at`),
          safeCount("favorites"),
          safeCount("watchlist"),
          safeCount("watch_history"),
          safeCount("site_feedback"),
          db.select(
            "media_reviews",
            `user_id=eq.${p.id}&select=id,content,created_at,media_type,media_id&order=id.desc&limit=3`
          ).catch(() => []),
          db.select(
            "bot_mutes",
            `user_id=eq.${p.id}&select=muted_until&muted_until=gt.${encodeURIComponent((/* @__PURE__ */ new Date()).toISOString())}`
          ).catch(() => [])
        ]);
        const lines = [
          `<b>${esc(p.name || p.username)}</b> (${esc(p.username)})`,
          `${esc(p.email)}`,
          `id: <code>${p.id}</code>`,
          `Joined ${ago(p.created_at)}`,
          `\u{1F4AC} Comments: ${reviews} \xB7 \u2764\uFE0F Favorites: ${favs ?? "\u2014"} \xB7 \u{1F516} Watchlist: ${wl ?? "\u2014"} \xB7 \u{1F558} History rows: ${hist ?? "\u2014"} \xB7 \u{1F4DD} Feedback: ${feedbacks ?? "\u2014"}`,
          `Strikes: ${strikes[0]?.strikes ?? 0}${strikes[0]?.last_reason ? ` (last: ${esc(strikes[0].last_reason)})` : ""}`
        ];
        if (ban.length) lines.push(`\u{1F6AB} <b>BANNED</b>${ban[0].reason ? ` \u2014 ${esc(ban[0].reason)}` : ""} (${ago(ban[0].banned_at)})`);
        if (mute.length) lines.push(`\u{1F507} <b>Muted</b> until ${esc(String(mute[0].muted_until).slice(0, 16).replace("T", " "))} UTC`);
        if (recent.length) {
          lines.push(`
<b>Latest comments</b>
` + recent.map((r) => `#${r.id} (${ago(r.created_at)})${r.media_type ? ` on ${esc(r.media_type)} ${esc(r.media_id)}` : ""}: ${esc((r.content ?? "").slice(0, 90))}`).join("\n"));
        }
        out.push(lines.join("\n"));
      }
      return out.join("\n\n");
    }
    case "ban": {
      const [id, ...why] = args.trim().split(/\s+/);
      if (!id) return "Usage: <code>/ban user_id optional reason</code>";
      await db.upsert("banned_users", { user_id: id, reason: why.join(" ") || null, banned_by: actor }, "user_id");
      await db.audit(actor, "ban", { user_id: id, reason: why.join(" ") });
      return `\u{1F6AB} Banned <code>${esc(id)}</code>. New comments from this id are blocked and removed.`;
    }
    case "unban": {
      const id = args.trim();
      if (!id) return "Usage: <code>/unban user_id</code>";
      const gone = await db.remove("banned_users", `user_id=eq.${encodeURIComponent(id)}`);
      await db.audit(actor, "unban", { user_id: id });
      return gone.length ? `\u2705 Unbanned <code>${esc(id)}</code>.` : "That id was not banned.";
    }
    case "banned": {
      const rows = await db.select("banned_users", "order=banned_at.desc&limit=20");
      return rows.length ? "<b>Banned</b>\n" + rows.map((r) => `<code>${esc(r.user_id)}</code> ${esc(r.reason ?? "")} (${ago(r.banned_at)})`).join("\n") : "Nobody is banned.";
    }
    case "mute": {
      const [id, minsRaw, ...why] = args.trim().split(/\s+/);
      const mins = clampInt(Number(minsRaw), 1, 43200, 0);
      if (!id || !mins) return "Usage: <code>/mute user_id minutes [reason]</code> (e.g. /mute abc-123 60 spam)";
      try {
        await db.upsert("bot_mutes", {
          user_id: id,
          muted_until: new Date(Date.now() + mins * 6e4).toISOString(),
          reason: why.join(" ") || null,
          muted_by: actor
        }, "user_id");
      } catch {
        return NEEDS_002;
      }
      await db.audit(actor, "mute", { user_id: id, minutes: mins, reason: why.join(" ") });
      return `\u{1F507} Muted <code>${esc(id)}</code> for ${humanMins(mins)}. Their comments are removed while muted.`;
    }
    case "unmute": {
      const id = args.trim();
      if (!id) return "Usage: <code>/unmute user_id</code>";
      try {
        const gone = await db.remove("bot_mutes", `user_id=eq.${encodeURIComponent(id)}`);
        await db.audit(actor, "unmute", { user_id: id });
        return gone.length ? `\u2705 Unmuted <code>${esc(id)}</code>.` : "That id is not muted.";
      } catch {
        return NEEDS_002;
      }
    }
    case "muted": {
      try {
        const rows = await db.select(
          "bot_mutes",
          `muted_until=gt.${encodeURIComponent((/* @__PURE__ */ new Date()).toISOString())}&order=muted_until.asc&limit=20&select=user_id,muted_until,reason`
        );
        return rows.length ? "<b>Muted now</b>\n" + rows.map((r) => `<code>${esc(r.user_id)}</code> until ${esc(r.muted_until.slice(0, 16).replace("T", " "))} \u2014 ${esc(r.reason ?? "")}`).join("\n") : "Nobody is muted.";
      } catch {
        return NEEDS_002;
      }
    }
    case "warn": {
      const [id, ...why] = args.trim().split(/\s+/);
      if (!id) return "Usage: <code>/warn user_id [reason]</code>";
      const strikes = await addStrike(db, id, why.join(" ") || "manual warning");
      await db.audit(actor, "warn", { user_id: id, strikes });
      return `\u26A0\uFE0F Warned <code>${esc(id)}</code> \u2014 now ${strikes} strike(s).`;
    }
    case "clearstrikes": {
      const id = args.trim();
      if (!id) return "Usage: <code>/clearstrikes user_id</code>";
      await db.upsert("user_strikes", { user_id: id, strikes: 0, last_reason: "cleared by admin", updated_at: (/* @__PURE__ */ new Date()).toISOString() }, "user_id");
      await db.audit(actor, "clearstrikes", { user_id: id });
      return `\u2705 Strikes reset for <code>${esc(id)}</code>.`;
    }
    case "strikes": {
      const rows = await db.select("user_strikes", "order=strikes.desc&limit=10");
      return rows.length ? "<b>Most strikes</b>\n" + rows.map((r) => `${r.strikes}\xD7 <code>${esc(r.user_id)}</code> ${esc(r.last_reason ?? "")}`).join("\n") : "No strikes yet.";
    }
    case "feedback": {
      const approved = args.trim().toLowerCase() === "approved";
      const rows = await db.select(
        "site_feedback",
        `status=eq.${approved ? "approved" : "pending"}&order=id.desc&limit=10`
      );
      if (!rows.length) return approved ? "No approved feedback yet." : "Nothing waiting for approval.";
      return `<b>${approved ? "Approved" : "Waiting"} feedback</b>
` + rows.map((f) => `#${f.id} ${stars(f.rating)} ${esc(f.user_name)} (${ago(f.created_at)})${f.image_url ? " \u{1F5BC}" : ""}
${esc(f.message.slice(0, 120))}`).join("\n\n") + `

${approved ? "/reject ID removes one." : "/approve ID shows it on the site. /reject ID deletes it."}`;
    }
    case "approve": {
      const id = Number(args);
      if (!Number.isInteger(id)) return "Usage: <code>/approve 12</code>";
      const rows = await db.update("site_feedback", `id=eq.${id}`, { status: "approved" });
      await db.audit(actor, "approve_feedback", { id });
      return rows.length ? `\u2705 Feedback #${id} is now live on the Feedback page.` : `No feedback #${id}.`;
    }
    case "reject": {
      const id = Number(args);
      if (!Number.isInteger(id)) return "Usage: <code>/reject 12</code>";
      const gone = await db.remove("site_feedback", `id=eq.${id}`);
      if (gone[0]) await deleteFeedbackImage(env, gone[0].image_url);
      await db.audit(actor, "reject_feedback", { id });
      return gone.length ? `\u{1F5D1} Deleted feedback #${id}.` : `No feedback #${id}.`;
    }
    case "digest":
      return await runDigest(env, db);
    case "cleanup":
      return await runCleanup(db);
    case "audit": {
      const n = clampInt(Number(args) || 10, 1, 20, 10);
      const rows = await db.select(
        "bot_audit_log",
        `order=id.desc&limit=${n}&select=actor,action,details,created_at`
      );
      return rows.length ? "<b>Recent bot audit log</b>\n" + rows.map((r) => `${ago(r.created_at)} \xB7 ${esc(r.actor)} \xB7 <b>${esc(r.action)}</b> ${esc(JSON.stringify(r.details ?? {}).slice(0, 120))}`).join("\n") : "Audit log is empty.";
    }
    case "backup": {
      const tables = ["profiles", "media_reviews", "site_notifications", "site_feedback", "banned_users", "user_strikes", "bot_audit_log"];
      const counts = await Promise.all(tables.map(async (t) => {
        try {
          return `${t},${await db.count(t)}`;
        } catch {
          return `${t},`;
        }
      }));
      await db.audit(actor, "backup", {});
      return `<b>Snapshot ${(/* @__PURE__ */ new Date()).toISOString().slice(0, 10)}</b>
<pre>${esc(counts.join("\n"))}</pre>
For a full backup use Supabase Dashboard \u2192 Database \u2192 Backups.`;
    }
    default:
      return `Unknown command. Try /help.`;
  }
}

// src/jobs/comments.ts
function modConfig(env) {
  let siteHost = "";
  try {
    siteHost = new URL(env.SITE_URL).hostname.replace(/^www\./, "");
  } catch {
  }
  return {
    banned: [...DEFAULT_BANNED_WORDS, ...list(env.BANNED_WORDS)],
    allowed: [...DEFAULT_ALLOWED_DOMAINS, ...siteHost ? [siteHost] : [], ...list(env.ALLOWED_DOMAINS)]
  };
}
async function queueForReview(db, r, reason, kind) {
  try {
    const rows = await db.insert("mod_review_queue", {
      comment_id: r.id,
      user_id: r.user_id,
      user_name: r.user_name,
      content: r.content,
      media_type: r.media_type,
      media_id: r.media_id,
      reason,
      kind: kind ?? "soft"
    });
    return rows.length > 0;
  } catch {
    return false;
  }
}
async function mutedUserIds(db) {
  try {
    const rows = await db.select(
      "bot_mutes",
      `select=user_id&muted_until=gt.${encodeURIComponent((/* @__PURE__ */ new Date()).toISOString())}`
    );
    return new Set(rows.map((b) => b.user_id));
  } catch {
    return /* @__PURE__ */ new Set();
  }
}
async function maybeAutoMute(env, db, userId, strikes) {
  const at = Math.trunc(num(env.AUTO_MUTE_AT_STRIKES, 5));
  if (at <= 0 || strikes < at) return "";
  const { mins } = ladder(strikes);
  const minutes = mins > 0 ? mins : 60;
  try {
    await db.upsert("bot_mutes", {
      user_id: userId,
      muted_until: new Date(Date.now() + minutes * 6e4).toISOString(),
      reason: `auto-mute at ${strikes} strikes`,
      muted_by: "bot"
    }, "user_id");
    await db.audit("bot", "user_auto_muted", { user_id: userId, strikes, minutes });
    return `Auto-muted for ${humanMins(minutes)}.`;
  } catch {
    return "";
  }
}
async function runComments(env, db) {
  const cfg = modConfig(env);
  const cursor = await db.getState("comment_cursor");
  if (!cursor) {
    const last = await db.select("media_reviews", "select=id&order=id.desc&limit=1");
    await db.setState("comment_cursor", { id: last[0]?.id ?? 0 });
    return 0;
  }
  const batch = await db.select("media_reviews", `id=gt.${cursor.id}&order=id.asc&limit=100`);
  if (!batch.length) return 0;
  const banned = new Set(
    (await db.select("banned_users", "select=user_id")).map((b) => b.user_id)
  );
  const muted = await mutedUserIds(db);
  const spam = findSpamWindow(batch);
  const lines = [];
  const queued = [];
  const warn = [];
  for (const r of batch) {
    const verdict = judgeV2(r.content ?? "", cfg);
    let removeReason = null;
    let reviewReason = null;
    if (banned.has(r.user_id)) removeReason = "banned user";
    else if (muted.has(r.user_id)) removeReason = "muted user";
    else if (spam.has(r.id)) removeReason = spam.get(r.id) ?? null;
    else if (verdict.action === "remove") removeReason = verdict.reason;
    else if (verdict.action === "review") reviewReason = verdict.reason;
    if (reviewReason) {
      if (await queueForReview(db, r, reviewReason, verdict.kind)) {
        queued.push(`\u2022 ${esc(r.user_name)}: ${esc(reviewReason)} \u2014 "${esc((r.content ?? "").slice(0, 60))}"`);
        await db.audit("bot", "comment_queued", { id: r.id, user_id: r.user_id, reason: reviewReason });
        continue;
      }
      removeReason = reviewReason;
    }
    if (!removeReason) continue;
    await db.remove("media_reviews", `id=eq.${r.id}`);
    lines.push(`\u2022 ${esc(r.user_name)}: ${esc(removeReason)} \u2014 "${esc((r.content ?? "").slice(0, 60))}"`);
    if (removeReason === "banned user" || removeReason === "muted user") continue;
    const cur = await db.select("user_strikes", `user_id=eq.${encodeURIComponent(r.user_id)}&select=strikes`);
    const strikes = (cur[0]?.strikes ?? 0) + 1;
    await db.upsert("user_strikes", {
      user_id: r.user_id,
      strikes,
      last_reason: removeReason,
      updated_at: (/* @__PURE__ */ new Date()).toISOString(),
      last_violated_at: (/* @__PURE__ */ new Date()).toISOString()
    }, "user_id").catch(async () => {
      await db.upsert("user_strikes", {
        user_id: r.user_id,
        strikes,
        last_reason: removeReason,
        updated_at: (/* @__PURE__ */ new Date()).toISOString()
      }, "user_id");
    });
    const muteNote = await maybeAutoMute(env, db, r.user_id, strikes);
    if ((strikes >= 3 || muteNote) && !warn.some((w) => w.includes(r.user_id))) {
      warn.push(`${esc(r.user_name)} has ${strikes} strikes. To ban: <code>/ban ${esc(r.user_id)}</code>${muteNote ? " " + muteNote : ""}`);
    }
    await db.audit("bot", "comment_removed", { id: r.id, user_id: r.user_id, reason: removeReason });
  }
  await db.setState("comment_cursor", { id: batch[batch.length - 1].id });
  if (lines.length || queued.length) {
    await notifyAdmins(
      env,
      (lines.length ? `\u{1F6E1} <b>Removed ${lines.length} comment(s)</b>
${lines.join("\n")}` : "") + (queued.length ? `

\u{1F440} <b>Held for review (${queued.length})</b> \u2014 /queue to inspect, /keep or /dropq to decide
${queued.join("\n")}` : "") + (warn.length ? "\n\n\u26A0\uFE0F " + warn.join("\n\u26A0\uFE0F ") : "")
    );
  }
  return lines.length;
}

// src/botMenus.ts
async function configureCommandMenus(env) {
  const publicCommands = [
    { command: "start", description: "About AnixTV updates" },
    { command: "help", description: "Where to follow AnixTV updates" }
  ];
  const set = async (scope, commands) => {
    const result = await tg(env, "setMyCommands", { scope, commands });
    if (!result?.ok) throw new Error("Telegram command menu configuration failed");
  };
  await set({ type: "default" }, publicCommands);
  await set({ type: "all_private_chats" }, publicCommands);
  await set({ type: "all_group_chats" }, []);
  for (const chatId of new Set(list(env.ADMIN_CHAT_IDS))) {
    await set(
      { type: "chat", chat_id: chatId },
      COMMANDS.map(([command, description]) => ({ command, description: description.slice(0, 256) }))
    );
  }
}

// src/index.ts
var makeDb = (env) => new Db(env.SUPABASE_URL.replace(/\/+$/, ""), env.SUPABASE_SERVICE_ROLE_KEY);
var isAdminChat = (env, chatId, chatType) => list(env.ADMIN_CHAT_IDS).includes(chatId) && chatType === "private";
async function onTelegram(req, env) {
  if (!timingSafeEqual(req.headers.get("x-telegram-bot-api-secret-token") ?? "", env.TELEGRAM_WEBHOOK_SECRET ?? "")) {
    return new Response("forbidden", { status: 403 });
  }
  const update = await req.json().catch(() => null);
  if (!update) return new Response("ok");
  const db = makeDb(env);
  if (typeof update.update_id === "number") {
    const first = await db.claimUpdate(update.update_id).catch(() => true);
    if (!first) return new Response("ok (duplicate)");
  }
  const cb = update.callback_query;
  if (cb?.data && cb?.from) {
    const chatId2 = String(cb.message?.chat?.id ?? cb.from.id);
    const chatType = cb.message?.chat?.type;
    const m2 = String(cb.data).match(/^fb:(approve|reject):(\d+)$/);
    if (!m2 || !isAdminChat(env, chatId2, chatType) || String(cb.from.id) !== chatId2) {
      await answerCallback(env, cb.id, "Not authorised.");
      return new Response("ok");
    }
    const reply = replyText(await handleCommand(env, db, `telegram:${chatId2}`, m2[1], m2[2]).catch(
      (e) => `\u26A0\uFE0F Failed: ${esc(e.message)}`
    ));
    await answerCallback(env, cb.id, reply.replace(/<[^>]+>/g, "").slice(0, 180));
    if (cb.message?.message_id) {
      await editMessage(
        env,
        chatId2,
        cb.message.message_id,
        `${esc(String(cb.message.text ?? "Feedback").split("\n")[0])}

${reply}`
      );
    }
    return new Response("ok");
  }
  const msg = update.message;
  if (!msg?.chat) return new Response("ok");
  const chatId = String(msg.chat.id);
  if (msg.chat.type !== "private" || String(msg.from?.id) !== chatId || msg.from?.is_bot) return new Response("ok");
  if (!isAdminChat(env, chatId, msg.chat.type)) {
    const channel = await getChannel(db);
    await send(
      env,
      chatId,
      "\u{1F4E3} <b>AnixTV Updates</b>\nFollow our channel for release posters, upcoming titles and site updates.",
      channel?.joinUrl ? { inline_keyboard: [[{ text: "\u{1F4E3} Join AnixTV Updates", url: channel.joinUrl }]] } : void 0
    );
    return new Response("ok");
  }
  if (msg.forward_origin || msg.forward_from_chat || msg.forward_date) {
    try {
      const result = await handleChannelForward(env, db, msg);
      if (result) await send(env, chatId, result);
    } catch (error) {
      await send(env, chatId, `\u26A0\uFE0F Channel setup: ${esc(error.message)}`);
    }
    return new Response("ok");
  }
  const m = String(msg.text ?? "").match(/^\/([a-zA-Z_]+)(?:@\w+)?\s*([\s\S]*)$/);
  if (!m) {
    return new Response("ok");
  }
  try {
    const reply = await handleCommand(env, db, `telegram:${chatId}`, m[1].toLowerCase(), m[2].trim());
    if (typeof reply === "string") await send(env, chatId, reply);
    else if (reply.photo) await sendPhotoOrText(env, chatId, reply.photo, reply.text);
    else await send(env, chatId, reply.text);
  } catch (e) {
    console.error(e);
    await send(env, chatId, `\u26A0\uFE0F Command failed: ${esc(e.message)}`);
  }
  return new Response("ok");
}
async function hmacHex(secret, body) {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function onGithub(req, env) {
  const body = await req.text();
  const sig = (req.headers.get("x-hub-signature-256") ?? "").replace(/^sha256=/, "");
  if (!env.GITHUB_WEBHOOK_SECRET) {
    return new Response("forbidden: secret not set on bot", { status: 403 });
  }
  if (!timingSafeEqual(sig, await hmacHex(env.GITHUB_WEBHOOK_SECRET, body))) {
    return new Response("forbidden: signature mismatch", { status: 403 });
  }
  const event = req.headers.get("x-github-event");
  if (event === "ping") return new Response("pong");
  const p = JSON.parse(body);
  const repo = esc(p.repository?.name ?? "repo");
  if (event === "push") {
    const branch = String(p.ref ?? "").replace("refs/heads/", "");
    const commits = p.commits ?? [];
    if (!commits.length) return new Response("ok");
    const lines = commits.slice(0, 5).map((c) => `\u2022 ${esc(String(c.message).split("\n")[0].slice(0, 100))}`);
    const more = commits.length > 5 ? `
\u2026and ${commits.length - 5} more` : "";
    await notifyAdmins(
      env,
      `\u{1F680} <b>Push to ${repo}</b> (${esc(branch)}) by ${esc(p.pusher?.name ?? "someone")}
${lines.join("\n")}${more}

Deploy starts now. To tell visitors, send:
<code>/update Title | Message</code>`
    );
    return new Response("ok");
  }
  if (event === "pull_request") {
    const pr = p.pull_request ?? {};
    const action = String(p.action ?? "");
    const merged = pr.merged ? "merged \u{1F389}" : action;
    await notifyAdmins(
      env,
      `\u{1F500} <b>PR #${pr.number} ${esc(merged)}</b> on ${repo}
${esc(pr.title ?? "")}
by ${esc(pr.user?.login ?? "someone")}` + (pr.html_url ? `
${esc(pr.html_url)}` : "")
    );
    return new Response("ok");
  }
  if (event === "release" && p.action === "published") {
    await notifyAdmins(
      env,
      `\u{1F3F7}\uFE0F <b>Release ${esc(p.release?.tag_name ?? "")}</b> on ${repo}
${esc(p.release?.name ?? "")}` + (p.release?.html_url ? `
${esc(p.release.html_url)}` : "")
    );
    return new Response("ok");
  }
  if (event === "workflow_run" && p.action === "completed" && p.workflow_run?.conclusion === "failure") {
    await notifyAdmins(
      env,
      `\u274C <b>Workflow failed:</b> ${esc(p.workflow_run?.name ?? "CI")} on ${repo}
${esc(p.workflow_run?.html_url ?? "")}`
    );
    return new Response("ok");
  }
  return new Response("ignored");
}
async function onSetup(req, url, env) {
  const key = req.method === "POST" ? (await req.text().catch(() => "")).trim() : url.searchParams.get("key") ?? "";
  if (!timingSafeEqual(key, env.SETUP_KEY ?? "")) return new Response("forbidden", { status: 403 });
  const missing = missingRequired(env);
  if (missing.length) {
    return Response.json({ ok: false, missing, note: "Set these in Cloudflare \u2192 Settings \u2192 Variables and Secrets, redeploy, then open /setup again." }, { status: 400 });
  }
  const hook = await tg(env, "setWebhook", {
    url: `${url.origin}/telegram`,
    secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ["message", "callback_query"]
  });
  await configureCommandMenus(env);
  return Response.json({ webhook: hook, commands: { ok: true }, note: "Public and private admin menus are configured." });
}
var index_default = {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/telegram") return onTelegram(req, env);
    if (req.method === "POST" && url.pathname === "/github") return onGithub(req, env);
    if ((req.method === "GET" || req.method === "POST") && url.pathname === "/setup") return onSetup(req, url, env);
    if (url.pathname === "/health") return new Response("Cineverse Bot: ok");
    return new Response("Cineverse Bot", { status: 200 });
  },
  async scheduled(event, env, ctx) {
    const db = makeDb(env);
    const guard = async (name, fn) => {
      try {
        await fn();
      } catch (e) {
        console.error(name, e);
        const key = `joberr:${name}`;
        const last = await db.getState(key).catch(() => null);
        if (!last || Date.now() - last.at > 36e5) {
          await db.setState(key, { at: Date.now() }).catch(() => {
          });
          await notifyAdmins(env, `\u26A0\uFE0F Bot job <b>${esc(name)}</b> failed: ${esc(e.message)}`).catch(() => {
          });
        }
      }
    };
    if (event.cron === "0 */6 * * *") {
      ctx.waitUntil(guard("releases", async () => {
        await runReleases(env, db, true);
        await drainChannelOutbox(env, db);
      }));
    } else if (event.cron === "15 4 * * *") {
      ctx.waitUntil(Promise.all([
        guard("digest", async () => {
          if (digestEnabled(env)) await notifyAdmins(env, await runDigest(env, db));
        }),
        guard("cleanup", () => runCleanup(db)),
        guard("scheduled", () => runDueScheduled(env, db)),
        guard("channel-daily", async () => {
          await channelDailyStatus(env, db);
          await runChannelFeed(env, db);
          await drainChannelOutbox(env, db);
        })
      ]));
    } else {
      ctx.waitUntil(Promise.all([
        guard("health", () => runHealth(env, db, true)),
        guard("comments", () => runComments(env, db)),
        guard("feedback", () => runFeedback(env, db)),
        guard("scheduled", () => runDueScheduled(env, db)),
        guard("channel", async () => {
          await runChannelFeed(env, db);
          await drainChannelOutbox(env, db);
        })
      ]));
    }
  }
};
export {
  index_default as default
};
