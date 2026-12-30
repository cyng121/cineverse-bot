import type { Env } from './env.ts';
import { list } from './env.ts';
import { Db } from './supabase.ts';
import { esc, tg, notifyAdmins, type InlineKeyboard } from './telegram.ts';
import { posterUrl } from './tmdb.ts';
import { sleep } from './util.ts';

const CONFIG = 'broadcast_channel_v1';
const DAY = 86400000;

export interface ChannelConfig {
  chatId: string;
  title: string;
  ownerId: string;
  connectedAt: string;
  joinUrl?: string;
}
export interface ChannelMessage {
  html: string;
  photo?: string | null;
  keyboard?: InlineKeyboard;
}
interface ChannelEvent extends ChannelMessage {
  chatId: string;
  expiresAt: string;
  done: boolean;
  attempts: number;
  messageId?: number;
}
interface Notice {
  id: number; kind: string; title: string; body?: string | null;
  image_url?: string | null; link?: string | null; created_at: string; expires_at?: string | null;
}
export interface SiteStatus {
  online: boolean;
  checkedAt: string;
  samples: { at: number; ok: boolean }[];
}

export const getChannel = (db: Db) => db.getState<ChannelConfig>(CONFIG);
const setupKey = (owner: string) => `channel_setup_pending:${owner}`;
const ownerAllowed = (env: Env, id: string) => list(env.ADMIN_CHAT_IDS).includes(id);

function boundedHtml(value: string | null | undefined, max: number): string {
  let result = '';
  for (const character of (value ?? '').replace(/\s+/g, ' ').trim()) {
    const encoded = esc(character);
    if (result.length + encoded.length > max - 1) return result + '…';
    result += encoded;
  }
  return result;
}

export function channelSiteButton(env: Env, link?: string | null): InlineKeyboard {
  const base = new URL(env.SITE_URL);
  let url = base.href;
  try {
    const candidate = new URL(link || '/', base);
    if (candidate.origin === base.origin && /^https?:$/.test(candidate.protocol)) url = candidate.href;
  } catch { /* use the homepage */ }
  return { inline_keyboard: [[{ text: '🔗 Open AnixTV', url }]] };
}

function invitation(raw: string | undefined): string | undefined {
  return raw && /^https:\/\/t\.me\/(?:\+[A-Za-z0-9_-]+|[A-Za-z0-9_]+)$/.test(raw) ? raw : undefined;
}

export async function beginChannelSetup(env: Env, db: Db, ownerId: string, joinUrl?: string): Promise<void> {
  if (!ownerAllowed(env, ownerId)) throw new Error('Owner access required');
  await db.setState(setupKey(ownerId), { at: Date.now(), joinUrl: invitation(joinUrl) });
}

export async function connectChannel(
  env: Env, db: Db, ownerId: string, target: string, joinUrl?: string,
): Promise<ChannelConfig> {
  if (!ownerAllowed(env, ownerId)) throw new Error('Owner access required');
  if (!/^(@[A-Za-z0-9_]+|-100\d+)$/.test(target)) {
    throw new Error('Use a channel @username or forward a channel post after /connectchannel.');
  }
  const [me, chat] = await Promise.all([
    tg(env, 'getMe', {}),
    tg(env, 'getChat', { chat_id: target }),
  ]);
  if (!me?.ok || !chat?.ok || chat.result.type !== 'channel') {
    throw new Error('Channel not found. Add this bot as a channel administrator first.');
  }
  const chatId = String(chat.result.id);
  const [owner, bot] = await Promise.all([
    tg(env, 'getChatMember', { chat_id: chatId, user_id: ownerId }),
    tg(env, 'getChatMember', { chat_id: chatId, user_id: me.result.id }),
  ]);
  if (!owner?.ok || !['creator', 'administrator'].includes(owner.result.status)) {
    throw new Error('Your Telegram account must own or administer this channel.');
  }
  if (!bot?.ok || bot.result.status !== 'administrator' || !bot.result.can_post_messages) {
    throw new Error('Enable Post Messages for the bot in the channel administrators settings.');
  }
  const old = await getChannel(db);
  const resolvedJoin = invitation(joinUrl) || invitation(env.CHANNEL_JOIN_URL)
    || (chat.result.username ? `https://t.me/${chat.result.username}` : undefined);
  if (old?.chatId === chatId) {
    const updated = old.joinUrl || !resolvedJoin ? old : { ...old, joinUrl: resolvedJoin };
    if (updated !== old) await db.setState(CONFIG, updated);
    await db.setState(setupKey(ownerId), { at: 0 });
    return updated;
  }
  const newest = await db.select<{ id: number }>('site_notifications', 'select=id&order=id.desc&limit=1');
  const config: ChannelConfig = {
    chatId, ownerId, title: String(chat.result.title || 'AnixTV Updates'),
    connectedAt: new Date().toISOString(),
    joinUrl: resolvedJoin,
  };
  // Start after all existing notices so private setup does not replay old posts.
  await db.setState(`channel_feed:${chatId}`, { id: newest[0]?.id ?? 0 });
  await db.setState(CONFIG, config);
  await db.setState(setupKey(ownerId), { at: 0 });
  await enqueueChannel(env, db, 'welcome', {
    html: '🎬 <b>Welcome to AnixTV Updates</b>\n\n'
      + '🌸 Movie, TV and anime release posters\n🗓️ Upcoming titles\n🚀 Published site updates\n🟢 Website availability updates'
      + '\n\nReact to posts to let us know what you like!'
      + '\n\n<i>Release information comes from TMDB. Release checks run every 6 hours.</i>',
    keyboard: channelSiteButton(env),
  });
  await db.audit(`telegram:${ownerId}`, 'channel_connected', { chat_id: chatId });
  return config;
}

/** Only the owner's real private-chat forward can finish a pending setup. */
export async function handleChannelForward(
  env: Env, db: Db, message: any,
): Promise<string | null> {
  if (message?.chat?.type !== 'private' || String(message?.from?.id) !== String(message.chat.id)
    || !ownerAllowed(env, String(message.from.id))) return null;
  const forwarded = message.forward_origin?.type === 'channel'
    ? message.forward_origin.chat : message.forward_from_chat;
  if (forwarded?.type !== 'channel') return null;
  const ownerId = String(message.from.id);
  const pending = await db.getState<{ at: number; joinUrl?: string }>(setupKey(ownerId));
  const pendingValid = !!pending && Date.now() - pending.at <= 3600000;
  const existing = await getChannel(db);
  if (!pendingValid && existing && existing.chatId !== String(forwarded.id)) {
    return 'A different channel is already connected. Send /connectchannel to switch, then forward a post from the new channel.';
  }
  const config = await connectChannel(env, db, ownerId, String(forwarded.id), pendingValid ? pending.joinUrl : undefined);
  await drainChannelOutbox(env, db);
  return `✅ Connected <b>${esc(config.title)}</b>.\n`
    + 'New release posters, published site updates and website status changes will be posted there.'
    + '\nYour admin commands and profile/user alerts stay in this private chat.';
}

export async function disconnectChannel(env: Env, db: Db, ownerId: string): Promise<void> {
  if (!ownerAllowed(env, ownerId)) throw new Error('Owner access required');
  await db.setState(CONFIG, null);
  await db.setState(setupKey(ownerId), { at: 0 });
}

export async function enqueueChannel(
  _env: Env, db: Db, eventId: string, message: ChannelMessage, sourceCreatedAt?: string,
): Promise<void> {
  const config = await getChannel(db);
  if (!config || (sourceCreatedAt && Date.parse(sourceCreatedAt) < Date.parse(config.connectedAt))) return;
  const value: ChannelEvent = {
    ...message, chatId: config.chatId, done: false, attempts: 0,
    expiresAt: new Date(Date.now() + 7 * DAY).toISOString(),
  };
  await db.insert('bot_state', {
    key: `channel_out:${config.chatId}:${eventId}`, value, updated_at: new Date().toISOString(),
  }, 'key');
}

export function channelNotice(env: Env, notice: Notice): ChannelMessage {
  const release = notice.kind === 'release';
  return {
    html: `${release ? '🎬' : '🚀'} <b>${release ? 'ANIXTV RELEASES' : 'ANIXTV SITE UPDATE'}</b>\n\n`
      + `<b>${boundedHtml(notice.title, 220)}</b>\n\n${boundedHtml(notice.body, 420)}`,
    photo: release ? posterUrl(notice.image_url) || null : null,
    keyboard: channelSiteButton(env, notice.link),
  };
}

let feedRun: Promise<void> | null = null;
export function runChannelFeed(env: Env, db: Db): Promise<void> {
  if (feedRun) return feedRun;
  const run = (async () => {
    const config = await getChannel(db);
    if (!config) return;
    const key = `channel_feed:${config.chatId}`;
    const cursor = await db.getState<{ id: number }>(key);
    if (!cursor) throw new Error('Channel feed baseline missing; reconnect the channel.');
    const notices = await db.select<Notice>('site_notifications',
      `id=gt.${cursor.id}&order=id.asc&limit=100&select=id,kind,title,body,image_url,link,created_at,expires_at`);
    for (const notice of notices) {
      if (['release', 'update', 'announcement'].includes(notice.kind)
        && (!notice.expires_at || Date.parse(notice.expires_at) > Date.now())) {
        await enqueueChannel(env, db, `notification:${notice.id}`, channelNotice(env, notice), notice.created_at);
      }
      await db.setState(key, { id: notice.id });
    }
  })();
  feedRun = run;
  const clear = () => { if (feedRun === run) feedRun = null; };
  void run.then(clear, clear);
  return run;
}

let lastPost = 0;
async function post(env: Env, chatId: string, method: string, data: object): Promise<any> {
  const delay = lastPost + 1100 - Date.now();
  if (delay > 0) await sleep(delay);
  lastPost = Date.now();
  return tg(env, method, { chat_id: chatId, ...data });
}

let deliveryRun: Promise<void> | null = null;
export function drainChannelOutbox(env: Env, db: Db): Promise<void> {
  if (deliveryRun) return deliveryRun;
  const run = (async () => {
    const config = await getChannel(db);
    if (!config) return;
    const rows = await db.select<{ key: string; value: ChannelEvent }>('bot_state',
      `key=like.channel_out:${config.chatId}:*&value->>done=eq.false&select=key,value&order=updated_at.asc&limit=20`);
    for (const row of rows) {
      // A disconnect/switch must also stop already queued posts.
      if ((await getChannel(db))?.chatId !== config.chatId) return;
      const event = row.value;
      if (event.chatId !== config.chatId) continue;
      if (Date.parse(event.expiresAt) <= Date.now()) {
        await db.setState(row.key, { ...event, done: true });
        continue;
      }
      let result: any;
      const markup = event.keyboard ? { reply_markup: event.keyboard } : {};
      if (event.photo) {
        result = await post(env, config.chatId, 'sendPhoto', {
          photo: event.photo, caption: event.html, parse_mode: 'HTML', ...markup,
        });
      }
      if (!result?.ok && result?.error_code !== 403) {
        result = await post(env, config.chatId, 'sendMessage', {
          text: event.html, parse_mode: 'HTML', disable_web_page_preview: true, ...markup,
        });
      }
      event.attempts++;
      if (result?.ok) {
        event.done = true;
        event.messageId = result.result?.message_id;
      }
      await db.setState(row.key, event);
      if (!result?.ok) {
        const last = await db.getState<{ at: number }>('channel_delivery_warning');
        if (!last || Date.now() - last.at > 3600000) {
          await db.setState('channel_delivery_warning', { at: Date.now() });
          await notifyAdmins(env, '⚠️ A channel post is waiting for retry. Check the bot’s Post Messages permission in your channel.');
        }
        if (result?.error_code === 403) return;
      }
    }
  })();
  deliveryRun = run;
  const clear = () => { if (deliveryRun === run) deliveryRun = null; };
  void run.then(clear, clear);
  return run;
}

export async function recordChannelSiteStatus(db: Db, online: boolean): Promise<void> {
  const old = await db.getState<SiteStatus>('channel_site_status_v1');
  const samples = (old?.samples ?? []).filter((sample) => sample.at > Date.now() - DAY);
  samples.push({ at: Date.now(), ok: online });
  await db.setState('channel_site_status_v1', {
    online, checkedAt: new Date().toISOString(), samples: samples.slice(-300),
  });
}

export async function channelDailyStatus(env: Env, db: Db): Promise<void> {
  const status = await db.getState<SiteStatus>('channel_site_status_v1');
  if (!status || Date.now() - Date.parse(status.checkedAt) > 15 * 60000) return;
  const samples = status.samples.filter((sample) => sample.at > Date.now() - DAY);
  if (!samples.length) return;
  const pct = (100 * samples.filter((sample) => sample.ok).length / samples.length).toFixed(1);
  await enqueueChannel(env, db, `daily-status:${new Date().toISOString().slice(0, 10)}`, {
    html: `${status.online ? '🟢' : '🔴'} <b>AnixTV daily website status</b>`
      + `\n\nWebsite: ${status.online ? 'Online' : 'Temporarily unavailable'}`
      + `\n📊 Sampled uptime: <b>${pct}%</b>`
      + '\n<i>Based on available website checks from the last 24 hours.</i>',
    keyboard: channelSiteButton(env),
  });
}
