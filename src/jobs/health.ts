import type { Env } from '../env';
import { Db, authHeaders } from '../supabase';
import { notifyAdmins, esc } from '../telegram';

interface Check { name: string; url: string; headers?: Record<string, string>; okIf?: (s: number) => boolean }
export interface CheckResult { name: string; ok: boolean; status: number | string; ms: number }

function checks(env: Env): Check[] {
  const sb = authHeaders(env.SUPABASE_SERVICE_ROLE_KEY);
  return [
    { name: 'Website', url: env.SITE_URL, okIf: (s) => s >= 200 && s < 400 },
    { name: 'Supabase database', url: `${env.SUPABASE_URL}/rest/v1/profiles?select=id&limit=1`, headers: sb },
    { name: 'Supabase auth', url: `${env.SUPABASE_URL}/auth/v1/health`, headers: { apikey: env.SUPABASE_SERVICE_ROLE_KEY } },
    { name: 'TMDB API', url: 'https://api.themoviedb.org/3/configuration', headers: { Authorization: `Bearer ${env.TMDB_READ_TOKEN}` } },
  ];
}

async function runOne(c: Check): Promise<CheckResult> {
  const t0 = Date.now();
  try {
    const res = await fetch(c.url, { headers: c.headers, signal: AbortSignal.timeout(8000), redirect: 'follow' });
    const ok = (c.okIf ?? ((s) => s === 200))(res.status);
    return { name: c.name, ok, status: res.status, ms: Date.now() - t0 };
  } catch (e) {
    return { name: c.name, ok: false, status: (e as Error).name === 'TimeoutError' ? 'timeout' : 'unreachable', ms: Date.now() - t0 };
  }
}

/** Run all checks. With alert=true, remember state and message admins on changes. */
export async function runHealth(env: Env, db: Db, alert: boolean): Promise<CheckResult[]> {
  const results = await Promise.all(checks(env).map(runOne));
  if (!alert) return results;

  for (const r of results) {
    const key = `health:${r.name}`;
    const prev = (await db.getState<{ fails: number; down: boolean; since?: string }>(key)) ?? { fails: 0, down: false };
    if (!r.ok) {
      const fails = prev.fails + 1;
      if (fails >= 2 && !prev.down) {
        await db.setState(key, { fails, down: true, since: new Date().toISOString() });
        await notifyAdmins(env, `🔴 <b>${esc(r.name)} is DOWN</b>\nStatus: ${esc(r.status)} (${r.ms} ms)`);
        await db.audit('bot', 'health_down', { name: r.name, status: r.status });
      } else {
        await db.setState(key, { ...prev, fails });
      }
    } else {
      if (prev.down) {
        const mins = prev.since ? Math.round((Date.now() - Date.parse(prev.since)) / 60000) : 0;
        await notifyAdmins(env, `🟢 <b>${esc(r.name)} is back</b> (down about ${mins} min)`);
        await db.audit('bot', 'health_recovered', { name: r.name });
      }
      if (prev.fails !== 0 || prev.down) await db.setState(key, { fails: 0, down: false });
    }
  }
  return results;
}

export function formatHealth(rs: CheckResult[]): string {
  return rs.map((r) => `${r.ok ? '🟢' : '🔴'} ${esc(r.name)}: ${esc(r.status)} (${r.ms} ms)`).join('\n');
}
