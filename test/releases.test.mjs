import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildReleaseCard } from '../src/jobs/releaseCards.ts';
import { runReleases } from '../src/jobs/releases.ts';
import { sendPhotoOrText } from '../src/telegram.ts';

const env = {
  SITE_URL: 'https://anixtv.buzz',
  ADMIN_CHAT_IDS: '1001',
  TELEGRAM_BOT_TOKEN: 'test-only',
  TMDB_READ_TOKEN: 'test-only',
};
const today = new Date().toISOString().slice(0, 10);
const tomorrow = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
const movie = {
  id: 101, title: 'Example & Movie', poster_path: '/poster.jpg',
  popularity: 80, vote_average: 8.1, release_date: today,
  overview: 'An example synopsis.', media_type: 'movie',
};
const anime = {
  id: 102, name: 'Example Anime', poster_path: '/anime.jpg',
  popularity: 5, vote_average: 0, first_air_date: today,
  original_language: 'ja', genre_ids: [16], media_type: 'tv',
};
const show = {
  id: 103, name: 'Example Show', poster_path: '/show.jpg',
  popularity: 60, vote_average: 7, first_air_date: today, media_type: 'tv',
};
const soon = { ...movie, id: 104, title: 'Upcoming Movie', release_date: tomorrow };
const hot = { ...movie, id: 105, title: 'Trending Movie', release_date: '2024-01-01' };
const QUEUE_KEY = 'release_photo_outbox_v1';

class FakeDb {
  inserted = [];
  existing = new Set();
  states = new Map();
  async getState(key) { return structuredClone(this.states.get(key) ?? null); }
  async setState(key, value) { this.states.set(key, structuredClone(value)); }
  async audit() {}
  async insert(table, rows, conflict) {
    assert.equal(table, 'site_notifications');
    assert.equal(conflict, 'dedupe_key');
    const added = [];
    for (const row of rows) {
      if (this.existing.has(row.dedupe_key)) continue;
      this.existing.add(row.dedupe_key);
      const saved = { id: this.inserted.length + 1, ...row };
      this.inserted.push(saved);
      added.push(saved);
    }
    return added;
  }
}

function fakeNetwork(t, { all = false, empty = false, telegram } = {}) {
  const originalFetch = globalThis.fetch;
  const calls = [];
  const discovers = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.telegram.org') {
      const method = url.pathname.split('/').at(-1);
      const body = JSON.parse(init.body);
      calls.push({ method, body });
      const result = telegram?.(method, body) ?? { ok: true, result: { message_id: calls.length } };
      return Response.json(result, { status: result.ok ? 200 : 400 });
    }
    assert.equal(url.hostname, 'api.themoviedb.org', 'No unexpected network access');
    discovers.push(url);
    let results = [];
    if (!empty) {
      const isAnime = url.searchParams.get('with_genres') === '16';
      const upcoming = (url.searchParams.get('primary_release_date.gte')
        || url.searchParams.get('first_air_date.gte') || '') > today;
      if (url.pathname.includes('/trending/')) {
        results = all ? [movie, hot] : [];
      } else if (isAnime) {
        assert.equal(url.searchParams.get('with_original_language'), 'ja');
        results = all && !upcoming && url.pathname.endsWith('/tv') ? [anime] : [];
      } else if (url.pathname.endsWith('/movie')) {
        results = upcoming ? (all ? [soon] : []) : [movie];
      } else if (url.pathname.endsWith('/tv')) {
        results = all && !upcoming ? [show, anime] : [];
      }
    }
    return Response.json({ results });
  };
  t.after(() => { globalThis.fetch = originalFetch; });
  return { calls, discovers };
}

test('release card uses an image, formatted details, and an absolute URL button', () => {
  const card = buildReleaseCard(env, movie, 'movie', 'release');
  assert.equal(card.photo, 'https://image.tmdb.org/t/p/w500/poster.jpg');
  assert.match(card.html, /🎬 <b>NEW MOVIE<\/b>/);
  assert.match(card.html, /Example &amp; Movie/);
  assert.match(card.html, /8\.1\/10/);
  assert.ok(card.html.includes(today));
  assert.ok(!card.html.includes('http'), 'No visible raw URLs in caption');
  assert.deepEqual(card.keyboard.inline_keyboard, [[{
    text: '🔗 Open on AnixTV', url: 'https://anixtv.buzz/movies/101',
  }]]);
});

test('anime and upcoming cards classify correctly without claiming stream availability', () => {
  const card = buildReleaseCard(env, anime, 'tv', 'release');
  assert.match(card.html, /🌸.*NEW ANIME/);
  assert.match(card.html, /Anime series/);
  assert.match(card.html, /Not rated yet/);
  assert.equal(card.keyboard.inline_keyboard[0][0].url, 'https://anixtv.buzz/tv/102');
  assert.ok(!card.html.includes('Now available'));
  assert.match(buildReleaseCard(env, soon, 'movie', 'soon').html, /COMING SOON/);
  assert.ok(!buildReleaseCard(env, { ...anime, original_language: 'en' }, 'tv', 'release').html.includes('NEW ANIME'));
});

test('long hostile metadata stays escaped and within a single Telegram photo caption', () => {
  const card = buildReleaseCard(env, {
    ...movie, title: '<b>&🚀'.repeat(300), overview: '<a href="x">&'.repeat(500),
  }, 'movie', 'release');
  assert.ok(card.html.length < 1000);
  assert.ok(!card.html.includes('<a href="x">'));
  assert.ok(!card.html.includes('<b><b>'));
  assert.match(card.html, /&lt;b&gt;&amp;/);
  assert.throws(() => buildReleaseCard({ SITE_URL: 'javascript:bad' }, movie, 'movie', 'release'));
});

test('release job sends private poster cards once across discovery overlap and repeated runs', async (t) => {
  const net = fakeNetwork(t, { all: true });
  const db = new FakeDb();
  const first = await runReleases(env, db, true);
  assert.equal(first.length, 5);
  assert.equal(net.calls.length, 5);
  assert.ok(net.calls.every(({ method, body }) => method === 'sendPhoto' && body.chat_id === '1001'));
  assert.equal(net.calls.filter(({ body }) => body.caption.includes('NEW ANIME')).length, 1);
  assert.equal(net.calls.filter(({ body }) => body.caption.includes('Example &amp; Movie')).length, 1);
  assert.ok(net.discovers.some((url) => url.searchParams.get('with_original_language') === 'ja'));
  assert.deepEqual(await db.getState(QUEUE_KEY), []);
  assert.deepEqual(await runReleases(env, db, true), []);
  assert.equal(net.calls.length, 5, 'No repeated announcements');
});

test('already inserted site notifications are not re-announced during rollout', async (t) => {
  const net = fakeNetwork(t);
  const db = new FakeDb();
  db.existing.add('release:movie:101');
  assert.deepEqual(await runReleases(env, db, true), []);
  assert.equal(net.calls.length, 0);
});

test('overlapping manual and scheduled checks share one discovery and delivery run', async (t) => {
  const net = fakeNetwork(t);
  const db = new FakeDb();
  const results = await Promise.all([runReleases(env, db, true), runReleases(env, db, true)]);
  assert.deepEqual(results[0], results[1]);
  assert.equal(net.calls.length, 1);
  assert.equal(db.inserted.length, 1);
});

test('failed poster falls back to formatted text with a labelled poster link and button', async (t) => {
  const net = fakeNetwork(t, {
    telegram: (method) => ({ ok: method !== 'sendPhoto', description: 'Image unavailable' }),
  });
  const db = new FakeDb();
  await runReleases(env, db, true);
  assert.deepEqual(net.calls.map((call) => call.method), ['sendPhoto', 'sendMessage']);
  const fallback = net.calls[1].body;
  assert.match(fallback.text, /<a href="https:\/\/image\.tmdb\.org[^"]+">View poster<\/a>/);
  assert.ok(!fallback.text.replace(/<[^>]*>/g, '').includes('https://'));
  assert.equal(fallback.reply_markup.inline_keyboard[0][0].url, 'https://anixtv.buzz/movies/101');
  assert.deepEqual(await db.getState(QUEUE_KEY), []);
});

test('failed recipient is retried from persistent state without resending to successful admins', async (t) => {
  let blocked = true;
  const net = fakeNetwork(t, {
    telegram: (_method, body) => ({ ok: !(blocked && body.chat_id === '1002'), description: 'Delivery failed' }),
  });
  const db = new FakeDb();
  const twoAdmins = { ...env, ADMIN_CHAT_IDS: '1001,1002,1001' };
  await runReleases(twoAdmins, db, true);
  const queue = await db.getState(QUEUE_KEY);
  assert.equal(queue.length, 1);
  assert.deepEqual(queue[0].remainingAdmins, ['1002']);
  blocked = false;
  await runReleases(twoAdmins, db, true);
  assert.deepEqual(await db.getState(QUEUE_KEY), []);
  assert.equal(net.calls.filter(({ body }) => body.chat_id === '1001').length, 1);
  assert.equal(net.calls.filter(({ body }) => body.chat_id === '1002').length, 3);
  assert.ok(net.calls.every(({ body }) => ['1001', '1002'].includes(body.chat_id)));
});

test('pending deliveries can be retried even when discovery returns no new candidates', async (t) => {
  const net = fakeNetwork(t, { empty: true });
  const db = new FakeDb();
  await db.setState(QUEUE_KEY, [{
    ...buildReleaseCard(env, movie, 'movie', 'release'),
    remainingAdmins: ['1001'], expiresAt: Date.now() + 60000,
  }]);
  assert.deepEqual(await runReleases(env, db, true), []);
  assert.equal(net.calls.length, 1);
  assert.deepEqual(await db.getState(QUEUE_KEY), []);
});

test('existing callback keyboards are retained on photo messages', async (t) => {
  const net = fakeNetwork(t);
  const keyboard = { inline_keyboard: [[{ text: 'Approve', callback_data: 'fb:approve:7' }]] };
  assert.equal(await sendPhotoOrText(env, '1001', 'https://example.com/poster.jpg', '<b>Feedback</b>', keyboard), true);
  assert.deepEqual(net.calls[0].body.reply_markup, keyboard);
});
