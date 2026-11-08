import type { Env } from '../env';
import { num } from '../env';
import { Db } from '../supabase';
import { notifyAdmins, esc } from '../telegram';

interface TmdbItem {
  id: number; title?: string; name?: string; overview?: string; poster_path?: string | null;
  popularity?: number; vote_average?: number; release_date?: string; first_air_date?: string;
}

async function tmdb(env: Env, path: string, params: Record<string, string>): Promise<TmdbItem[]> {
  const qs = new URLSearchParams({ language: 'en-US', include_adult: 'false', ...params });
  const res = await fetch(`https://api.themoviedb.org/3${path}?${qs}`, {
    headers: { Authorization: `Bearer ${env.TMDB_READ_TOKEN}`, Accept: 'application/json' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`TMDB ${res.status} on ${path}`);
  return ((await res.json()) as { results: TmdbItem[] }).results ?? [];
}

const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
const short = (s: string | undefined, n: number) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};

/** Add "new release" and "coming soon" notifications. Duplicates are skipped by dedupe_key. */
export async function runReleases(env: Env, db: Db, notify: boolean): Promise<string[]> {
  const minPop = num(env.MIN_POPULARITY, 30);
  const max = num(env.MAX_RELEASES_PER_RUN, 5);
  const rows: object[] = [];

  const [newMovies, newShows, soonMovies] = await Promise.all([
    tmdb(env, '/discover/movie', { sort_by: 'popularity.desc', 'primary_release_date.gte': day(-3), 'primary_release_date.lte': day(0) }),
    tmdb(env, '/discover/tv', { sort_by: 'popularity.desc', 'first_air_date.gte': day(-3), 'first_air_date.lte': day(0) }),
    tmdb(env, '/discover/movie', { sort_by: 'popularity.desc', 'primary_release_date.gte': day(1), 'primary_release_date.lte': day(10) }),
  ]);

  const pick = (xs: TmdbItem[], n: number) => xs.filter((x) => (x.popularity ?? 0) >= minPop && x.poster_path).slice(0, n);

  for (const m of pick(newMovies, max)) {
    rows.push({
      kind: 'release', title: `New movie: ${m.title}`,
      body: short(m.overview, 160) || 'Now available on Cineverse.',
      image_url: m.poster_path, link: `/movies/${m.id}`, media_id: m.id, media_type: 'movie',
      dedupe_key: `release:movie:${m.id}`,
    });
  }
  for (const t of pick(newShows, Math.max(1, Math.floor(max / 2)))) {
    rows.push({
      kind: 'release', title: `New show: ${t.name}`,
      body: short(t.overview, 160) || 'New series just started.',
      image_url: t.poster_path, link: `/tv/${t.id}`, media_id: t.id, media_type: 'tv',
      dedupe_key: `release:tv:${t.id}`,
    });
  }
  for (const m of pick(soonMovies, 3)) {
    rows.push({
      kind: 'release', title: `Coming soon: ${m.title}`,
      body: `Releases ${m.release_date}. ${short(m.overview, 130)}`.trim(),
      image_url: m.poster_path, link: `/movies/${m.id}`, media_id: m.id, media_type: 'movie',
      dedupe_key: `soon:movie:${m.id}`,
    });
  }

  if (!rows.length) return [];
  const added = await db.insert<{ id: number; title: string }>('site_notifications', rows, 'dedupe_key');
  if (added.length) {
    await db.audit('bot', 'releases_added', { count: added.length });
    if (notify) {
      await notifyAdmins(env, `📣 <b>${added.length} new notification(s) added to the site</b>\n` + added.map((a) => `• ${esc(a.title)}`).join('\n'));
    }
  }
  return added.map((a) => a.title);
}
