// src/env.ts
var num = (v, d) => {
  const n = Number(v);
  return Number.isFinite(n) && v !== void 0 && v !== "" ? n : d;
};
var list = (v) => (v ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);

// src/supabase.ts
function authHeaders(key) {
  return key.startsWith("sb_secret_") ? { apikey: key } : { apikey: key, Authorization: `Bearer ${key}` };
}
var Db = class {
  constructor(url, key) {
    this.url = url;
    this.key = key;
  }
  headers(extra = {}) {
    return { ...authHeaders(this.key), "Content-Type": "application/json", ...extra };
  }
  async call(path, init) {
    const res = await fetch(`${this.url}/rest/v1/${path}`, init);
    if (!res.ok) throw new Error(`Supabase ${res.status} on ${path.split("?")[0]}: ${(await res.text()).slice(0, 200)}`);
    return res;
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
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return res.json();
}
async function send(env, chatId, html) {
  const text = html.length > 3900 ? html.slice(0, 3900) + "\n\u2026(cut)" : html;
  await tg(env, "sendMessage", {
    chat_id: chatId,
    text,
    parse_mode: "HTML",
    disable_web_page_preview: true
  });
}
async function notifyAdmins(env, html) {
  await Promise.allSettled(list(env.ADMIN_CHAT_IDS).map((id) => send(env, id, html)));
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
async function runHealth(env, db, alert) {
  const results = await Promise.all(checks(env).map(runOne));
  if (!alert) return results;
  for (const r of results) {
    const key = `health:${r.name}`;
    const prev = await db.getState(key) ?? { fails: 0, down: false };
    if (!r.ok) {
      const fails = prev.fails + 1;
      if (fails >= 2 && !prev.down) {
        await db.setState(key, { fails, down: true, since: (/* @__PURE__ */ new Date()).toISOString() });
        await notifyAdmins(env, `\u{1F534} <b>${esc(r.name)} is DOWN</b>
Status: ${esc(r.status)} (${r.ms} ms)`);
        await db.audit("bot", "health_down", { name: r.name, status: r.status });
      } else {
        await db.setState(key, { ...prev, fails });
      }
    } else {
      if (prev.down) {
        const mins = prev.since ? Math.round((Date.now() - Date.parse(prev.since)) / 6e4) : 0;
        await notifyAdmins(env, `\u{1F7E2} <b>${esc(r.name)} is back</b> (down about ${mins} min)`);
        await db.audit("bot", "health_recovered", { name: r.name });
      }
      if (prev.fails !== 0 || prev.down) await db.setState(key, { fails: 0, down: false });
    }
  }
  return results;
}
function formatHealth(rs) {
  return rs.map((r) => `${r.ok ? "\u{1F7E2}" : "\u{1F534}"} ${esc(r.name)}: ${esc(r.status)} (${r.ms} ms)`).join("\n");
}

// src/jobs/releases.ts
async function tmdb(env, path, params) {
  const qs = new URLSearchParams({ language: "en-US", include_adult: "false", ...params });
  const res = await fetch(`https://api.themoviedb.org/3${path}?${qs}`, {
    headers: { Authorization: `Bearer ${env.TMDB_READ_TOKEN}`, Accept: "application/json" },
    signal: AbortSignal.timeout(1e4)
  });
  if (!res.ok) throw new Error(`TMDB ${res.status} on ${path}`);
  return (await res.json()).results ?? [];
}
var day = (offset) => new Date(Date.now() + offset * 864e5).toISOString().slice(0, 10);
var short = (s, n) => {
  const t = (s ?? "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "\u2026" : t;
};
async function runReleases(env, db, notify) {
  const minPop = num(env.MIN_POPULARITY, 30);
  const max = num(env.MAX_RELEASES_PER_RUN, 5);
  const rows = [];
  const [newMovies, newShows, soonMovies] = await Promise.all([
    tmdb(env, "/discover/movie", { sort_by: "popularity.desc", "primary_release_date.gte": day(-3), "primary_release_date.lte": day(0) }),
    tmdb(env, "/discover/tv", { sort_by: "popularity.desc", "first_air_date.gte": day(-3), "first_air_date.lte": day(0) }),
    tmdb(env, "/discover/movie", { sort_by: "popularity.desc", "primary_release_date.gte": day(1), "primary_release_date.lte": day(10) })
  ]);
  const pick = (xs, n) => xs.filter((x) => (x.popularity ?? 0) >= minPop && x.poster_path).slice(0, n);
  for (const m of pick(newMovies, max)) {
    rows.push({
      kind: "release",
      title: `New movie: ${m.title}`,
      body: short(m.overview, 160) || "Now available on Cineverse.",
      image_url: m.poster_path,
      link: `/movies/${m.id}`,
      media_id: m.id,
      media_type: "movie",
      dedupe_key: `release:movie:${m.id}`
    });
  }
  for (const t of pick(newShows, Math.max(1, Math.floor(max / 2)))) {
    rows.push({
      kind: "release",
      title: `New show: ${t.name}`,
      body: short(t.overview, 160) || "New series just started.",
      image_url: t.poster_path,
      link: `/tv/${t.id}`,
      media_id: t.id,
      media_type: "tv",
      dedupe_key: `release:tv:${t.id}`
    });
  }
  for (const m of pick(soonMovies, 3)) {
    rows.push({
      kind: "release",
      title: `Coming soon: ${m.title}`,
      body: `Releases ${m.release_date}. ${short(m.overview, 130)}`.trim(),
      image_url: m.poster_path,
      link: `/movies/${m.id}`,
      media_id: m.id,
      media_type: "movie",
      dedupe_key: `soon:movie:${m.id}`
    });
  }
  if (!rows.length) return [];
  const added = await db.insert("site_notifications", rows, "dedupe_key");
  if (added.length) {
    await db.audit("bot", "releases_added", { count: added.length });
    if (notify) {
      await notifyAdmins(env, `\u{1F4E3} <b>${added.length} new notification(s) added to the site</b>
` + added.map((a) => `\u2022 ${esc(a.title)}`).join("\n"));
    }
  }
  return added.map((a) => a.title);
}

// src/commands.ts
var COMMANDS = [
  ["status", "Site health and quick numbers"],
  ["stats", "Users, comments, notifications"],
  ["health", "Check website, Supabase and TMDB now"],
  ["announce", "Send a site announcement: Title | Message | /link"],
  ["update", "Post a site update: Title | Message | /link"],
  ["notifications", "Latest notifications with ids"],
  ["delnotif", "Delete a notification by id"],
  ["releases", "Check for new releases now"],
  ["comments", "Latest comments with ids"],
  ["delcomment", "Delete a comment by id"],
  ["user", "Look up a user by email, username or id"],
  ["ban", "Ban a user id from commenting"],
  ["unban", "Remove a ban"],
  ["banned", "List banned users"],
  ["strikes", "Users with the most strikes"],
  ["help", "Show this list"]
];
var UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
var ago = (iso) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 6e4));
  return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};
function helpText() {
  return "<b>Cineverse Bot</b>\n" + COMMANDS.map(([c, d]) => `/${c} - ${esc(d)}`).join("\n");
}
function parseNotice(args) {
  const parts = args.split("|").map((s) => s.trim());
  if (!parts[0]) return null;
  const link = parts[2] ? parts[2] : null;
  return { title: parts[0], body: parts[1] ?? "", link };
}
async function handleCommand(env, db, actor, cmd, args) {
  switch (cmd) {
    case "start":
    case "help":
      return helpText();
    case "health": {
      return "<b>Health</b>\n" + formatHealth(await runHealth(env, db, false));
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
      const added = await runReleases(env, db, false);
      return added.length ? `\u2705 Added ${added.length}:
` + added.map((t) => `\u2022 ${esc(t)}`).join("\n") : "Nothing new to add right now.";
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
    case "user": {
      const q = args.trim();
      if (!q) return "Usage: <code>/user email, username or id</code>";
      const filter = UUID.test(q) ? `id=eq.${q}` : q.includes("@") ? `email=ilike.${encodeURIComponent(q)}` : `username=ilike.${encodeURIComponent(q)}`;
      const ps = await db.select("profiles", `${filter}&limit=3`);
      if (!ps.length) return "No user found.";
      const out = [];
      for (const p of ps) {
        const [reviews, strikes, ban] = await Promise.all([
          db.count("media_reviews", `user_id=eq.${p.id}`),
          db.select("user_strikes", `user_id=eq.${p.id}&select=strikes`),
          db.select("banned_users", `user_id=eq.${p.id}&select=user_id`)
        ]);
        out.push(`<b>${esc(p.name || p.username)}</b> (${esc(p.username)})
${esc(p.email)}
id: <code>${p.id}</code>
Joined ${ago(p.created_at)}
Comments: ${reviews}, strikes: ${strikes[0]?.strikes ?? 0}${ban.length ? ", \u{1F6AB} BANNED" : ""}`);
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
    case "strikes": {
      const rows = await db.select("user_strikes", "order=strikes.desc&limit=10");
      return rows.length ? "<b>Most strikes</b>\n" + rows.map((r) => `${r.strikes}\xD7 <code>${esc(r.user_id)}</code> ${esc(r.last_reason ?? "")}`).join("\n") : "No strikes yet.";
    }
    default:
      return `Unknown command /${esc(cmd)}.

${helpText()}`;
  }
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
function judge(text, cfg) {
  if (hasProfanity(text, cfg.banned)) return "inappropriate language";
  if (hasBadLink(text, cfg.allowed)) return "link that is not allowed";
  return null;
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
  const toRemove = /* @__PURE__ */ new Map();
  const perUser = /* @__PURE__ */ new Map();
  for (const r of batch) {
    const reason = banned.has(r.user_id) ? "banned user" : judge(r.content ?? "", cfg);
    if (reason) toRemove.set(r.id, reason);
    perUser.set(r.user_id, [...perUser.get(r.user_id) ?? [], r]);
  }
  for (const posts of perUser.values()) {
    const seen = /* @__PURE__ */ new Map();
    posts.forEach((p, i) => {
      const k = norm(p.content ?? "");
      const n = (seen.get(k) ?? 0) + 1;
      seen.set(k, n);
      if (!toRemove.has(p.id) && k.length > 0 && n >= 3) toRemove.set(p.id, "repeated comment");
      else if (!toRemove.has(p.id) && i >= 5) toRemove.set(p.id, "comment flooding");
    });
  }
  const lines = [];
  const warn = [];
  for (const r of batch) {
    const reason = toRemove.get(r.id);
    if (!reason) continue;
    await db.remove("media_reviews", `id=eq.${r.id}`);
    lines.push(`\u2022 ${esc(r.user_name)}: ${esc(reason)} \u2014 "${esc((r.content ?? "").slice(0, 60))}"`);
    if (reason === "banned user") continue;
    const cur = await db.select("user_strikes", `user_id=eq.${encodeURIComponent(r.user_id)}&select=strikes`);
    const strikes = (cur[0]?.strikes ?? 0) + 1;
    await db.upsert("user_strikes", { user_id: r.user_id, strikes, last_reason: reason, updated_at: (/* @__PURE__ */ new Date()).toISOString() }, "user_id");
    if (strikes >= 3 && !warn.includes(r.user_id)) warn.push(`${esc(r.user_name)} has ${strikes} strikes. To ban: <code>/ban ${esc(r.user_id)}</code>`);
    await db.audit("bot", "comment_removed", { id: r.id, user_id: r.user_id, reason });
  }
  await db.setState("comment_cursor", { id: batch[batch.length - 1].id });
  if (lines.length) {
    await notifyAdmins(env, `\u{1F6E1} <b>Removed ${lines.length} comment(s)</b>
${lines.join("\n")}${warn.length ? "\n\n\u26A0\uFE0F " + warn.join("\n\u26A0\uFE0F ") : ""}`);
  }
  return lines.length;
}

// src/index.ts
var makeDb = (env) => new Db(env.SUPABASE_URL.replace(/\/+$/, ""), env.SUPABASE_SERVICE_ROLE_KEY);
function same(a, b) {
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}
async function onTelegram(req, env) {
  if (!same(req.headers.get("x-telegram-bot-api-secret-token") ?? "", env.TELEGRAM_WEBHOOK_SECRET)) {
    return new Response("forbidden", { status: 403 });
  }
  const update = await req.json().catch(() => null);
  const msg = update?.message;
  if (!msg?.text || !msg.chat) return new Response("ok");
  const chatId = String(msg.chat.id);
  const isAdmin = list(env.ADMIN_CHAT_IDS).includes(chatId) && msg.chat.type === "private";
  if (!isAdmin) {
    await send(env, chatId, `Not authorised.
Your chat id is <code>${esc(chatId)}</code>.
Put it in ADMIN_CHAT_IDS to use this bot.`);
    return new Response("ok");
  }
  const m = msg.text.match(/^\/([a-zA-Z_]+)(?:@\w+)?\s*([\s\S]*)$/);
  if (!m) return new Response("ok");
  try {
    const reply = await handleCommand(env, makeDb(env), `telegram:${chatId}`, m[1].toLowerCase(), m[2].trim());
    await send(env, chatId, reply);
  } catch (e) {
    console.error(e);
    await send(env, chatId, `\u26A0\uFE0F Command failed: ${esc(e.message)}`);
  }
  return new Response("ok");
}
async function onSetup(url, env) {
  if (!same(url.searchParams.get("key") ?? "", env.SETUP_KEY)) return new Response("forbidden", { status: 403 });
  const hook = await tg(env, "setWebhook", {
    url: `${url.origin}/telegram`,
    secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ["message"]
  });
  const cmds = await tg(env, "setMyCommands", {
    commands: COMMANDS.map(([command, description]) => ({ command, description }))
  });
  return Response.json({ webhook: hook, commands: cmds, note: "If both say ok:true you are done. Now message your bot on Telegram." });
}
var index_default = {
  async fetch(req, env) {
    const url = new URL(req.url);
    if (req.method === "POST" && url.pathname === "/telegram") return onTelegram(req, env);
    if (req.method === "GET" && url.pathname === "/setup") return onSetup(url, env);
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
      ctx.waitUntil(guard("releases", () => runReleases(env, db, true)));
    } else {
      ctx.waitUntil(Promise.all([
        guard("health", () => runHealth(env, db, true)),
        guard("comments", () => runComments(env, db))
      ]));
    }
  }
};
export {
  index_default as default
};
