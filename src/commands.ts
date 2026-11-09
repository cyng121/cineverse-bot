import type { Env } from './env';
import { Db } from './supabase';
import { esc } from './telegram';
import { stars, deleteFeedbackImage, type FeedbackRow } from './jobs/feedback';
import { runHealth, formatHealth } from './jobs/health';
import { runReleases } from './jobs/releases';

export const COMMANDS: [string, string][] = [
  ['status', 'Site health and quick numbers'],
  ['stats', 'Users, comments, notifications'],
  ['health', 'Check website, Supabase and TMDB now'],
  ['announce', 'Send a site announcement: Title | Message | /link'],
  ['update', 'Post a site update: Title | Message | /link'],
  ['notifications', 'Latest notifications with ids'],
  ['delnotif', 'Delete a notification by id'],
  ['releases', 'Check for new releases now'],
  ['comments', 'Latest comments with ids'],
  ['delcomment', 'Delete a comment by id'],
  ['user', 'Look up a user by email, username or id'],
  ['ban', 'Ban a user id from commenting'],
  ['unban', 'Remove a ban'],
  ['banned', 'List banned users'],
  ['strikes', 'Users with the most strikes'],
  ['feedback', 'Feedback waiting for approval (or: /feedback approved)'],
  ['approve', 'Show a feedback on the site by id'],
  ['reject', 'Delete a feedback (and its picture) by id'],
  ['help', 'Show this list'],
];

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ago = (iso: string) => {
  const m = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 60000));
  return m < 60 ? `${m}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`;
};

export function helpText(): string {
  return '<b>Cineverse Bot</b>\n' + COMMANDS.map(([c, d]) => `/${c} - ${esc(d)}`).join('\n');
}

function parseNotice(args: string): { title: string; body: string; link: string | null } | null {
  const parts = args.split('|').map((s) => s.trim());
  if (!parts[0]) return null;
  const link = parts[2] ? parts[2] : null;
  return { title: parts[0], body: parts[1] ?? '', link };
}

export async function handleCommand(env: Env, db: Db, actor: string, cmd: string, args: string): Promise<string> {
  switch (cmd) {
    case 'start':
    case 'help':
      return helpText();

    case 'health': {
      return '<b>Health</b>\n' + formatHealth(await runHealth(env, db, false));
    }

    case 'status': {
      const [h, users, comments24, notifs] = await Promise.all([
        runHealth(env, db, false),
        db.count('profiles'),
        db.count('media_reviews', `created_at=gt.${new Date(Date.now() - 86400000).toISOString()}`),
        db.count('site_notifications'),
      ]);
      return `<b>Status</b>\n${formatHealth(h)}\n\n👤 Users: ${users}\n💬 Comments (24h): ${comments24}\n🔔 Notifications: ${notifs}`;
    }

    case 'stats': {
      const since = new Date(Date.now() - 86400000).toISOString();
      const [users, newUsers, reviews, reviews24, notifs, banned] = await Promise.all([
        db.count('profiles'), db.count('profiles', `created_at=gt.${since}`),
        db.count('media_reviews'), db.count('media_reviews', `created_at=gt.${since}`),
        db.count('site_notifications'), db.count('banned_users'),
      ]);
      const [fav, wl, hist] = await Promise.all([db.count('favorites'), db.count('watchlist'), db.count('watch_history')]);
      return `<b>Stats</b>\n👤 Users: ${users} (+${newUsers} in 24h)\n💬 Comments: ${reviews} (+${reviews24} in 24h)\n❤️ Favorites: ${fav}\n🔖 Watchlist items: ${wl}\n🕘 History rows: ${hist}\n🔔 Notifications: ${notifs}\n🚫 Banned: ${banned}`;
    }

    case 'announce':
    case 'update': {
      const n = parseNotice(args);
      if (!n) return `Usage: <code>/${cmd} Title | Message | /optional-link</code>`;
      const rows = await db.insert<{ id: number }>('site_notifications', {
        kind: cmd === 'update' ? 'update' : 'announcement', title: n.title, body: n.body || null, link: n.link,
      });
      await db.audit(actor, cmd, { id: rows[0]?.id, title: n.title });
      return `✅ Published (id ${rows[0]?.id}). It shows in the site bell now.`;
    }

    case 'notifications': {
      const rows = await db.select<{ id: number; kind: string; title: string; created_at: string }>(
        'site_notifications', 'select=id,kind,title,created_at&order=created_at.desc&limit=8');
      return rows.length
        ? '<b>Latest notifications</b>\n' + rows.map((r) => `#${r.id} [${r.kind}] ${esc(r.title)} (${ago(r.created_at)})`).join('\n')
        : 'No notifications yet.';
    }

    case 'delnotif': {
      const id = Number(args);
      if (!Number.isInteger(id)) return 'Usage: <code>/delnotif 12</code>';
      const gone = await db.remove('site_notifications', `id=eq.${id}`);
      await db.audit(actor, 'delnotif', { id });
      return gone.length ? `🗑 Deleted notification #${id}.` : `No notification #${id}.`;
    }

    case 'releases': {
      const added = await runReleases(env, db, false);
      return added.length ? `✅ Added ${added.length}:\n` + added.map((t) => `• ${esc(t)}`).join('\n') : 'Nothing new to add right now.';
    }

    case 'comments': {
      const n = Math.min(Math.max(Number(args) || 8, 1), 20);
      const rows = await db.select<{ id: number; user_name: string; user_id: string; content: string; created_at: string }>(
        'media_reviews', `select=id,user_name,user_id,content,created_at&order=id.desc&limit=${n}`);
      return rows.length
        ? '<b>Latest comments</b>\n' + rows.map((r) => `#${r.id} ${esc(r.user_name)} (${ago(r.created_at)}): ${esc((r.content ?? '').slice(0, 80))}`).join('\n')
        : 'No comments.';
    }

    case 'delcomment': {
      const id = Number(args);
      if (!Number.isInteger(id)) return 'Usage: <code>/delcomment 123</code>';
      const gone = await db.remove('media_reviews', `id=eq.${id}`);
      await db.audit(actor, 'delcomment', { id });
      return gone.length ? `🗑 Deleted comment #${id}.` : `No comment #${id}.`;
    }

    case 'user': {
      const q = args.trim();
      if (!q) return 'Usage: <code>/user email, username or id</code>';
      const filter = UUID.test(q) ? `id=eq.${q}` : q.includes('@') ? `email=ilike.${encodeURIComponent(q)}` : `username=ilike.${encodeURIComponent(q)}`;
      const ps = await db.select<{ id: string; email: string; username: string; name: string; created_at: string }>('profiles', `${filter}&limit=3`);
      if (!ps.length) return 'No user found.';
      const out: string[] = [];
      for (const p of ps) {
        const [reviews, strikes, ban] = await Promise.all([
          db.count('media_reviews', `user_id=eq.${p.id}`),
          db.select<{ strikes: number }>('user_strikes', `user_id=eq.${p.id}&select=strikes`),
          db.select('banned_users', `user_id=eq.${p.id}&select=user_id`),
        ]);
        out.push(`<b>${esc(p.name || p.username)}</b> (${esc(p.username)})\n${esc(p.email)}\nid: <code>${p.id}</code>\nJoined ${ago(p.created_at)}\nComments: ${reviews}, strikes: ${strikes[0]?.strikes ?? 0}${ban.length ? ', 🚫 BANNED' : ''}`);
      }
      return out.join('\n\n');
    }

    case 'ban': {
      const [id, ...why] = args.trim().split(/\s+/);
      if (!id) return 'Usage: <code>/ban user_id optional reason</code>';
      await db.upsert('banned_users', { user_id: id, reason: why.join(' ') || null, banned_by: actor }, 'user_id');
      await db.audit(actor, 'ban', { user_id: id, reason: why.join(' ') });
      return `🚫 Banned <code>${esc(id)}</code>. New comments from this id are blocked and removed.`;
    }

    case 'unban': {
      const id = args.trim();
      if (!id) return 'Usage: <code>/unban user_id</code>';
      const gone = await db.remove('banned_users', `user_id=eq.${encodeURIComponent(id)}`);
      await db.audit(actor, 'unban', { user_id: id });
      return gone.length ? `✅ Unbanned <code>${esc(id)}</code>.` : 'That id was not banned.';
    }

    case 'banned': {
      const rows = await db.select<{ user_id: string; reason: string | null; banned_at: string }>('banned_users', 'order=banned_at.desc&limit=20');
      return rows.length ? '<b>Banned</b>\n' + rows.map((r) => `<code>${esc(r.user_id)}</code> ${esc(r.reason ?? '')} (${ago(r.banned_at)})`).join('\n') : 'Nobody is banned.';
    }

    case 'strikes': {
      const rows = await db.select<{ user_id: string; strikes: number; last_reason: string | null }>('user_strikes', 'order=strikes.desc&limit=10');
      return rows.length ? '<b>Most strikes</b>\n' + rows.map((r) => `${r.strikes}× <code>${esc(r.user_id)}</code> ${esc(r.last_reason ?? '')}`).join('\n') : 'No strikes yet.';
    }

    case 'feedback': {
      const approved = args.trim().toLowerCase() === 'approved';
      const rows = await db.select<FeedbackRow>('site_feedback',
        `status=eq.${approved ? 'approved' : 'pending'}&order=id.desc&limit=10`);
      if (!rows.length) return approved ? 'No approved feedback yet.' : 'Nothing waiting for approval.';
      return `<b>${approved ? 'Approved' : 'Waiting'} feedback</b>\n` + rows.map((f) =>
        `#${f.id} ${stars(f.rating)} ${esc(f.user_name)} (${ago(f.created_at)})${f.image_url ? ' 🖼' : ''}\n${esc(f.message.slice(0, 120))}`).join('\n\n') +
        `\n\n${approved ? '/reject ID removes one.' : '/approve ID shows it on the site. /reject ID deletes it.'}`;
    }

    case 'approve': {
      const id = Number(args);
      if (!Number.isInteger(id)) return 'Usage: <code>/approve 12</code>';
      const rows = await db.update<FeedbackRow>('site_feedback', `id=eq.${id}`, { status: 'approved' });
      await db.audit(actor, 'approve_feedback', { id });
      return rows.length ? `✅ Feedback #${id} is now live on the Feedback page.` : `No feedback #${id}.`;
    }

    case 'reject': {
      const id = Number(args);
      if (!Number.isInteger(id)) return 'Usage: <code>/reject 12</code>';
      const gone = await db.remove<FeedbackRow>('site_feedback', `id=eq.${id}`);
      if (gone[0]) await deleteFeedbackImage(env, gone[0].image_url);
      await db.audit(actor, 'reject_feedback', { id });
      return gone.length ? `🗑 Feedback #${id} deleted.` : `No feedback #${id}.`;
    }

    default:
      return `Unknown command /${esc(cmd)}.\n\n${helpText()}`;
  }
}
