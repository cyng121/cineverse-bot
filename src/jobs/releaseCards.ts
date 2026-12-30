import type { Env } from '../env.ts';
import { esc, type InlineKeyboard } from '../telegram.ts';
import { itemTitle, posterUrl, type MediaType, type TmdbItem } from '../tmdb.ts';

export type ReleaseEvent = 'release' | 'soon' | 'trending';

export interface ReleaseCard {
  key: string;
  photo: string | null;
  html: string;
  keyboard: InlineKeyboard;
}

export const isAnime = (item: TmdbItem) =>
  item.original_language === 'ja' && (item.genre_ids ?? []).includes(16);

// Budget the escaped HTML, not only visible characters, so a title containing
// entities cannot push a photo caption over Telegram's 1024-character limit.
function boundedHtml(value: string | undefined, budget: number): string {
  let result = '';
  for (const character of (value ?? '').replace(/\s+/g, ' ').trim()) {
    const encoded = esc(character);
    if (result.length + encoded.length > budget - 1) return result + '…';
    result += encoded;
  }
  return result;
}

export function buildReleaseCard(
  env: Pick<Env, 'SITE_URL'>,
  item: TmdbItem,
  type: MediaType,
  event: ReleaseEvent,
): ReleaseCard {
  const anime = isAnime(item);
  const category = anime ? (type === 'movie' ? 'Anime movie' : 'Anime series')
    : type === 'movie' ? 'Movie' : 'TV series';
  const icon = event === 'soon' ? '🗓️' : event === 'trending' ? '🔥'
    : anime ? '🌸' : type === 'movie' ? '🎬' : '📺';
  const heading = event === 'soon' ? 'COMING SOON' : event === 'trending' ? 'TRENDING'
    : anime ? 'NEW ANIME' : type === 'movie' ? 'NEW MOVIE' : 'NEW TV SERIES';
  const rawDate = type === 'movie' ? item.release_date : item.first_air_date;
  const date = rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : '';
  const year = date ? ` (${date.slice(0, 4)})` : '';
  const rating = typeof item.vote_average === 'number' && item.vote_average > 0
    ? `${item.vote_average.toFixed(1)}/10` : 'Not rated yet';
  const dateLabel = event === 'soon' ? 'Expected' : type === 'movie' ? 'Release date' : 'First aired';
  const lines = [
    `${icon} <b>${heading}</b>`,
    '',
    `<b>${boundedHtml(itemTitle(item), 200)}${year}</b>`,
    `🎞️ ${category}`,
    `⭐ TMDB: ${rating}`,
    `📅 ${dateLabel}: ${date || 'To be announced'}`,
    '',
    boundedHtml(item.overview || 'More details are available on AnixTV.', 420),
    '',
    '<i>Release information from TMDB.</i>',
  ];
  const site = new URL(env.SITE_URL);
  if (site.protocol !== 'https:' && site.protocol !== 'http:') throw new Error('Invalid SITE_URL');
  const link = new URL(`/${type === 'movie' ? 'movies' : 'tv'}/${item.id}`, site).href;
  return {
    key: `${event}:${type}:${item.id}`,
    photo: posterUrl(item.poster_path, 'w500') || null,
    html: lines.join('\n'),
    keyboard: {
      inline_keyboard: [[{ text: '🔗 Open on AnixTV', url: link }]],
    },
  };
}
