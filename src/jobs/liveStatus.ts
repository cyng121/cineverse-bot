import { bool, list } from '../env.ts';
import type { Env } from '../env.ts';
import { Db } from '../supabase.ts';
import { tg } from '../telegram.ts';

export const LIVE_TARGET_KEY = 'live_status_target_v1';
const IST_OFFSET_MS = 330 * 60_000; // UTC+05:30, no DST
const HEARTBEAT_INTERVAL_MS = 60_000;

export interface LiveStatusTarget {
  chatId: string;
  messageId: number;
  enabled: boolean;
  /** True only when the owner explicitly stopped the panel with /live off. */
  autoDisabled?: boolean;
  startedAt: string;
  peakDate: string;
  peak: number;
  updatedAt?: string;
}

const autoLiveEnabled = (env: Env) => bool(env.LIVE_STATUS_AUTO, false);
const presenceReady = (env: Env) => Boolean(env.PRESENCE_STATS_URL && env.PRESENCE_STATS_SECRET);

export interface PresenceSnapshot {
  live: number;
  windowSeconds: number;
  checkedAt: string;
}

export function istParts(now = new Date()): { date: string; time: string } {
  const ist = new Date(now.getTime() + IST_OFFSET_MS).toISOString();
  return { date: ist.slice(0, 10), time: `${ist.slice(11, 19)} IST` };
}

export async function fetchPresenceSnapshot(env: Env): Promise<PresenceSnapshot | null> {
  if (!env.PRESENCE_STATS_URL || !env.PRESENCE_STATS_SECRET) return null;
  try {
    const res = await fetch(env.PRESENCE_STATS_URL, {
      headers: { 'x-presence-secret': env.PRESENCE_STATS_SECRET },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as any;
    if (!data?.ok || typeof data.live !== 'number' || !Number.isFinite(data.live) || data.live < 0) return null;
    const windowSeconds = Number(data.windowSeconds);
    return {
      live: Math.floor(data.live),
      windowSeconds: Number.isFinite(windowSeconds) && windowSeconds > 0 ? windowSeconds : 30,
      checkedAt: typeof data.checkedAt === 'string' ? data.checkedAt : new Date().toISOString(),
    };
  } catch {
    return null;
  }
}

export function buildLiveStatusText(
  snapshot: PresenceSnapshot | null,
  peak: number,
  now = new Date(),
): string {
  const { time } = istParts(now);
  return [
    '🟢 <b>AnixTV Live Status</b>',
    '',
    `👥 Live users now: <b>${snapshot ? snapshot.live : '—'}</b>`,
    `🏆 Peak today: <b>${Math.max(0, Math.floor(peak))}</b>`,
    snapshot ? '🟢 Website: <b>Online</b>' : '🟡 Website status: <b>Waiting for site data</b>',
    `🕒 Updated: <b>${time}</b>`,
    '',
    '<i>🔄 Refreshes automatically every 5 seconds.</i>',
  ].join('\n');
}

export async function runLiveStatus(
  env: Env,
  db: Db,
): Promise<'updated' | 'skipped' | 'disabled' | 'failed'> {
  const target = await db.getState<LiveStatusTarget>(LIVE_TARGET_KEY);
  if (!target?.enabled || !target.chatId || !target.messageId) {
    // Auto mode: start the private panel if it was never created or was
    // deleted from the chat. An explicit /live off stays off until /live.
    if (!autoLiveEnabled(env) || !presenceReady(env)) return 'skipped';
    if (target && !target.enabled && target.autoDisabled) return 'skipped';
    const ownerChat = target?.chatId || list(env.ADMIN_CHAT_IDS)[0];
    if (!ownerChat) return 'skipped';
    const started = await startLiveStatus(env, db, ownerChat);
    return started ? 'updated' : 'failed';
  }

  const snapshot = await fetchPresenceSnapshot(env);
  const now = new Date();
  const { date } = istParts(now);
  const sameDay = target.peakDate === date;
  let peak = sameDay ? Math.max(0, target.peak ?? 0) : 0;
  if (snapshot) peak = Math.max(peak, snapshot.live);
  const text = buildLiveStatusText(snapshot, peak, now);

  const edited = await tg(env, 'editMessageText', {
    chat_id: target.chatId,
    message_id: target.messageId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
  if (!edited?.ok) {
    const description = String(edited?.description ?? '');
    // Telegram returns this when two edits produce identical text (for example
    // a manual /live refresh within the same second as the background loop).
    // The message is already up to date, so treat it as a successful refresh.
    if (!/message is not modified/i.test(description)) {
      if (/message to edit not found|message can't be edited|message_id_invalid/i.test(description)) {
        await db.setState(LIVE_TARGET_KEY, {
          ...target,
          enabled: false,
          autoDisabled: false,
          updatedAt: now.toISOString(),
        });
        return 'disabled';
      }
      return 'failed';
    }
  }

  // Avoid writing on every 5-second tick: persist peak changes immediately,
  // otherwise only a once-a-minute heartbeat proves the loop is alive.
  const heartbeatDue = !target.updatedAt || Number.isNaN(Date.parse(target.updatedAt))
    || now.getTime() - Date.parse(target.updatedAt) >= HEARTBEAT_INTERVAL_MS;
  if (peak !== target.peak || date !== target.peakDate || heartbeatDue) {
    await db.setState(LIVE_TARGET_KEY, {
      ...target,
      peak,
      peakDate: date,
      updatedAt: now.toISOString(),
    });
  }
  return 'updated';
}

/** Starts a live status message for the owner, or refreshes the existing one. */
export async function startLiveStatus(
  env: Env,
  db: Db,
  chatId: string,
): Promise<{ target: LiveStatusTarget; reused: boolean } | null> {
  const existing = await db.getState<LiveStatusTarget>(LIVE_TARGET_KEY);
  if (existing?.enabled && existing.chatId === chatId) {
    const outcome = await runLiveStatus(env, db);
    if (outcome === 'updated') return { target: existing, reused: true };
    if (outcome === 'failed') return null;
  }

  const snapshot = await fetchPresenceSnapshot(env);
  const now = new Date();
  const { date } = istParts(now);
  const peak = snapshot?.live ?? 0;
  const text = buildLiveStatusText(snapshot, peak, now);
  const sent = await tg(env, 'sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
  if (!sent?.ok || !sent.result?.message_id) return null;

  const target: LiveStatusTarget = {
    chatId,
    messageId: sent.result.message_id,
    enabled: true,
    startedAt: now.toISOString(),
    peakDate: date,
    peak,
    updatedAt: now.toISOString(),
  };
  await db.setState(LIVE_TARGET_KEY, target);
  return { target, reused: false };
}

export async function stopLiveStatus(env: Env, db: Db): Promise<'stopped' | 'inactive'> {
  const target = await db.getState<LiveStatusTarget>(LIVE_TARGET_KEY);
  if (!target?.enabled) return 'inactive';
  await db.setState(LIVE_TARGET_KEY, {
    ...target,
    enabled: false,
    autoDisabled: true,
    updatedAt: new Date().toISOString(),
  });
  await tg(env, 'editMessageText', {
    chat_id: target.chatId,
    message_id: target.messageId,
    text: '⏹ <b>Live site status stopped.</b>\nUse /live to start it again.',
    parse_mode: 'HTML',
  });
  return 'stopped';
}
