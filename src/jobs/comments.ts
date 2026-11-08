import type { Env } from '../env';
import { list } from '../env';
import { Db } from '../supabase';
import { notifyAdmins, esc } from '../telegram';
import { DEFAULT_BANNED_WORDS, DEFAULT_ALLOWED_DOMAINS, hasProfanity, hasBadLink, norm } from '../moderation';

interface Review { id: number; user_id: string; user_name: string; content: string; media_type: string; media_id: number; created_at: string }

export interface ModConfig { banned: string[]; allowed: string[] }
export function modConfig(env: Env): ModConfig {
  let siteHost = '';
  try { siteHost = new URL(env.SITE_URL).hostname.replace(/^www\./, ''); } catch { /* ignore */ }
  return {
    banned: [...DEFAULT_BANNED_WORDS, ...list(env.BANNED_WORDS)],
    allowed: [...DEFAULT_ALLOWED_DOMAINS, ...(siteHost ? [siteHost] : []), ...list(env.ALLOWED_DOMAINS)],
  };
}

/** Pure decision for one comment. Returns a reason or null. */
export function judge(text: string, cfg: ModConfig): string | null {
  if (hasProfanity(text, cfg.banned)) return 'inappropriate language';
  if (hasBadLink(text, cfg.allowed)) return 'link that is not allowed';
  return null;
}

/** Scan comments posted since the last run, remove bad ones, record strikes. */
export async function runComments(env: Env, db: Db): Promise<number> {
  const cfg = modConfig(env);
  const cursor = await db.getState<{ id: number }>('comment_cursor');

  if (!cursor) {
    // First run: start from now, do not touch old comments.
    const last = await db.select<{ id: number }>('media_reviews', 'select=id&order=id.desc&limit=1');
    await db.setState('comment_cursor', { id: last[0]?.id ?? 0 });
    return 0;
  }

  const batch = await db.select<Review>('media_reviews', `id=gt.${cursor.id}&order=id.asc&limit=100`);
  if (!batch.length) return 0;

  const banned = new Set(
    (await db.select<{ user_id: string }>('banned_users', 'select=user_id')).map((b) => b.user_id),
  );

  const toRemove = new Map<number, string>();
  const perUser = new Map<string, Review[]>();
  for (const r of batch) {
    const reason = banned.has(r.user_id) ? 'banned user' : judge(r.content ?? '', cfg);
    if (reason) toRemove.set(r.id, reason);
    perUser.set(r.user_id, [...(perUser.get(r.user_id) ?? []), r]);
  }
  // Spam: 3rd+ identical comment, or more than 5 comments in one scan window
  for (const posts of perUser.values()) {
    const seen = new Map<string, number>();
    posts.forEach((p, i) => {
      const k = norm(p.content ?? '');
      const n = (seen.get(k) ?? 0) + 1;
      seen.set(k, n);
      if (!toRemove.has(p.id) && k.length > 0 && n >= 3) toRemove.set(p.id, 'repeated comment');
      else if (!toRemove.has(p.id) && i >= 5) toRemove.set(p.id, 'comment flooding');
    });
  }

  const lines: string[] = [];
  const warn: string[] = [];
  for (const r of batch) {
    const reason = toRemove.get(r.id);
    if (!reason) continue;
    await db.remove('media_reviews', `id=eq.${r.id}`);
    lines.push(`• ${esc(r.user_name)}: ${esc(reason)} — "${esc((r.content ?? '').slice(0, 60))}"`);
    if (reason === 'banned user') continue;
    const cur = await db.select<{ strikes: number }>('user_strikes', `user_id=eq.${encodeURIComponent(r.user_id)}&select=strikes`);
    const strikes = (cur[0]?.strikes ?? 0) + 1;
    await db.upsert('user_strikes', { user_id: r.user_id, strikes, last_reason: reason, updated_at: new Date().toISOString() }, 'user_id');
    if (strikes >= 3 && !warn.includes(r.user_id)) warn.push(`${esc(r.user_name)} has ${strikes} strikes. To ban: <code>/ban ${esc(r.user_id)}</code>`);
    await db.audit('bot', 'comment_removed', { id: r.id, user_id: r.user_id, reason });
  }

  await db.setState('comment_cursor', { id: batch[batch.length - 1].id });

  if (lines.length) {
    await notifyAdmins(env, `🛡 <b>Removed ${lines.length} comment(s)</b>\n${lines.join('\n')}${warn.length ? '\n\n⚠️ ' + warn.join('\n⚠️ ') : ''}`);
  }
  return lines.length;
}
