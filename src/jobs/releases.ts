import type { Env } from '../env.ts';
import { list, num } from '../env.ts';
import { Db } from '../supabase.ts';
import { sendPhotoOrText } from '../telegram.ts';
import { tmdbList, trending, itemTitle, type MediaType, type TmdbItem } from '../tmdb.ts';
import { buildReleaseCard, isAnime, type ReleaseCard, type ReleaseEvent } from './releaseCards.ts';
import { enqueueChannel } from '../channel.ts';

const day = (offset: number) => new Date(Date.now() + offset * 86400000).toISOString().slice(0, 10);
const inDays = (n: number) => new Date(Date.now() + n * 86400000).toISOString();
const short = (s: string | undefined, n: number) => {
  const t = (s ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
};
const ratingNote = (m: TmdbItem) => (m.vote_average ? ` ★${m.vote_average.toFixed(1)}` : '');
const QUEUE_KEY = 'release_photo_outbox_v1';

interface NotificationRow {
  created_at?: string;
  kind: 'release';
  title: string;
  body: string;
  image_url: string | null;
  link: string;
  media_id: number;
  media_type: MediaType;
  dedupe_key: string;
  expires_at: string;
}

interface PendingCard extends ReleaseCard {
  remainingAdmins: string[];
  expiresAt: number;
}

// The VM's scheduled job and a manual /releases can overlap. Share one run so
// both cannot drain the same outbox concurrently in this worker process.
let activeRun: Promise<string[]> | null = null;

export function runReleases(env: Env, db: Db, notify: boolean): Promise<string[]> {
  if (activeRun) return activeRun;
  const run = collectReleases(env, db, notify);
  activeRun = run;
  const clear = () => { if (activeRun === run) activeRun = null; };
  void run.then(clear, clear);
  return run;
}

async function deliverCards(env: Env, db: Db, pending: PendingCard[], added: ReleaseCard[]): Promise<void> {
  const admins = [...new Set(list(env.ADMIN_CHAT_IDS))];
  let queue = pending.filter((card) => card.expiresAt > Date.now()).map((card) => ({
    ...card,
    remainingAdmins: card.remainingAdmins.filter((id) => admins.includes(id)),
  }));
  for (const card of added) {
    if (!queue.some((entry) => entry.key === card.key)) {
      queue.push({ ...card, remainingAdmins: [...admins], expiresAt: Date.now() + 14 * 86400000 });
    }
  }
  queue = queue.filter((card) => card.remainingAdmins.length > 0);
  // Persist before sending; failed recipients survive a restart and are retried
  // on the next release check. Existing bot_state is used, no SQL migration.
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

async function collectReleases(env: Env, db: Db, notify: boolean): Promise<string[]> {
  const minPop = num(env.MIN_POPULARITY, 30);
  const minAnimePop = num(env.MIN_ANIME_POPULARITY, 0);
  const minRating = num(env.MIN_RATING, 0);
  const max = Math.min(20, Math.max(1, Math.floor(num(env.MAX_RELEASES_PER_RUN, 5))));
  const animeMax = Math.min(10, Math.max(1, Math.floor(num(env.MAX_ANIME_RELEASES_PER_RUN, 3))));
  const pending = notify ? await db.getState<PendingCard[]>(QUEUE_KEY) ?? [] : [];
  const rows: NotificationRow[] = [];
  const cards = new Map<string, ReleaseCard>();
  const seenMedia = new Set<string>();

  const recentMovie = { sort_by: 'popularity.desc', 'primary_release_date.gte': day(-3), 'primary_release_date.lte': day(0) };
  const recentTv = { sort_by: 'popularity.desc', 'first_air_date.gte': day(-3), 'first_air_date.lte': day(0) };
  const futureMovie = { sort_by: 'popularity.desc', 'primary_release_date.gte': day(1), 'primary_release_date.lte': day(10) };
  const futureTv = { sort_by: 'popularity.desc', 'first_air_date.gte': day(1), 'first_air_date.lte': day(10) };
  const anime = { with_genres: '16', with_original_language: 'ja' };

  const [newMovies, newShows, soonMovies, soonShows, hot, newAnimeMovies, newAnimeShows, soonAnimeMovies, soonAnimeShows] = await Promise.all([
    tmdbList(env, '/discover/movie', recentMovie),
    tmdbList(env, '/discover/tv', recentTv),
    tmdbList(env, '/discover/movie', futureMovie),
    tmdbList(env, '/discover/tv', futureTv),
    trending(env, 'all').catch(() => [] as TmdbItem[]),
    tmdbList(env, '/discover/movie', { ...recentMovie, ...anime }),
    tmdbList(env, '/discover/tv', { ...recentTv, ...anime }),
    tmdbList(env, '/discover/movie', { ...futureMovie, ...anime }),
    tmdbList(env, '/discover/tv', { ...futureTv, ...anime }),
  ]);

  const pick = (xs: TmdbItem[], n: number, threshold = minPop) =>
    xs.filter((x) => (x.popularity ?? 0) >= threshold && (x.vote_average ?? 0) >= minRating && x.poster_path).slice(0, n);

  const add = (items: TmdbItem[], type: MediaType, event: ReleaseEvent) => {
    for (const item of items) {
      // A release appearing in both general discovery and anime/trending gets
      // one card in this run. Keep the existing DB keys for cross-run dedupe.
      const identity = `${type}:${item.id}`;
      if (seenMedia.has(identity)) continue;
      seenMedia.add(identity);
      const label = isAnime(item) ? 'anime' : type === 'movie' ? 'movie' : 'show';
      const prefix = event === 'release' ? `New ${label}` : event === 'soon' ? 'Coming soon' : 'Trending';
      const card = buildReleaseCard(env, item, type, event);
      const date = type === 'movie' ? item.release_date : item.first_air_date;
      rows.push({
        kind: 'release',
        title: `${prefix}: ${itemTitle(item)}${event === 'soon' ? '' : ratingNote(item)}`,
        body: event === 'soon'
          ? `${type === 'movie' ? 'Releases' : 'Starts'} ${date || 'soon'}. ${short(item.overview, 130)}`.trim()
          : short(item.overview, 160) || 'New release information from TMDB.',
        image_url: item.poster_path || null,
        link: `/${type === 'movie' ? 'movies' : 'tv'}/${item.id}`,
        media_id: item.id,
        media_type: type,
        dedupe_key: card.key,
        expires_at: inDays(event === 'release' ? 30 : 14),
      });
      cards.set(card.key, card);
    }
  };

  add(pick(newMovies, max), 'movie', 'release');
  add(pick(newShows, Math.max(1, Math.floor(max / 2))), 'tv', 'release');
  add(pick(newAnimeMovies, animeMax, minAnimePop), 'movie', 'release');
  add(pick(newAnimeShows, animeMax, minAnimePop), 'tv', 'release');
  add(pick(soonMovies, 3), 'movie', 'soon');
  add(pick(soonShows, 2), 'tv', 'soon');
  add(pick(soonAnimeMovies, Math.min(2, animeMax), minAnimePop), 'movie', 'soon');
  add(pick(soonAnimeShows, Math.min(2, animeMax), minAnimePop), 'tv', 'soon');
  for (const item of pick(hot, 2)) {
    if (item.media_type !== 'movie' && item.media_type !== 'tv') continue;
    add([item], item.media_type, 'trending');
  }

  const added = rows.length
    ? await db.insert<NotificationRow & { id: number }>('site_notifications', rows, 'dedupe_key')
    : [];
  if (added.length) await db.audit('bot', 'releases_added', { count: added.length });
  if (notify) {
    // Only newly inserted rows produce alerts. Previously announced titles
    // remain deduplicated even after this formatter is deployed.
    const newCards = added.map((row) => cards.get(row.dedupe_key)).filter((card): card is ReleaseCard => !!card);
    await deliverCards(env, db, pending, newCards);
    for (const row of added) {
      const card = cards.get(row.dedupe_key);
      if (card) await enqueueChannel(env, db, `notification:${row.id}`, card, row.created_at);
    }
  }
  return added.map((row) => row.title);
}
