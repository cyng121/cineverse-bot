import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  beginChannelSetup, connectChannel, disconnectChannel, handleChannelForward,
  enqueueChannel, runChannelFeed, drainChannelOutbox, recordChannelSiteStatus,
  channelDailyStatus, channelNotice,
} from '../src/channel.ts';
import { configureCommandMenus } from '../src/botMenus.ts';
import worker from '../src/index.ts';

const env = {
  SITE_URL: 'https://anixtv.buzz', SUPABASE_URL: 'https://supabase.test',
  ADMIN_CHAT_IDS: '1001', TELEGRAM_BOT_TOKEN: 'test-only',
  TELEGRAM_WEBHOOK_SECRET: 'webhook-test-only', SUPABASE_SERVICE_ROLE_KEY: 'db-test-only',
};
const target = '-1001234567';
const CONFIG = 'broadcast_channel_v1';
const config = {
  chatId: target, ownerId: '1001', title: 'AnixTV Test Channel',
  connectedAt: '2020-01-01T00:00:00.000Z',
};
const notice = {
  id: 11, kind: 'update', title: 'New site layout', body: 'A published update',
  link: '/movies', created_at: new Date().toISOString(),
};

class FakeDb {
  states = new Map();
  notices = [];
  async getState(key) { return structuredClone(this.states.get(key) ?? null); }
  async setState(key, value) { this.states.set(key, structuredClone(value)); }
  async audit() {}
  async insert(table, row, conflict) {
    assert.equal(table, 'bot_state');
    assert.equal(conflict, 'key');
    if (this.states.has(row.key)) return [];
    this.states.set(row.key, structuredClone(row.value));
    return [row];
  }
  async select(table, query) {
    if (table === 'site_notifications') {
      if (query.includes('order=id.desc')) return this.notices.slice(-1);
      const cursor = Number(/id=gt\.(\d+)/.exec(query)?.[1] || 0);
      return this.notices.filter((row) => row.id > cursor);
    }
    assert.equal(table, 'bot_state');
    return [...this.states].filter(([key, value]) =>
      key.startsWith(`channel_out:${target}:`) && value?.done === false)
      .map(([key, value]) => ({ key, value: structuredClone(value) }));
  }
}

function telegramMock(t, overrides = {}) {
  const original = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.telegram.org');
    const method = url.pathname.split('/').at(-1);
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    let result;
    if (method === 'getMe') result = { id: 777, username: 'ExampleBot' };
    else if (method === 'getChat') result = { id: Number(target), type: 'channel', title: 'AnixTV Test Channel' };
    else if (method === 'getChatMember') result = String(body.user_id) === '1001'
      ? { status: 'creator' } : { status: 'administrator', can_post_messages: true };
    else result = { message_id: calls.length };
    const response = overrides.reply?.(method, body) ?? { ok: true, result };
    return Response.json(response, { status: response.ok ? 200 : response.error_code || 400 });
  };
  t.after(() => { globalThis.fetch = original; });
  return calls;
}

test('channel setup verifies owner and bot permissions, and starts after existing notices', async (t) => {
  const calls = telegramMock(t);
  const db = new FakeDb();
  db.notices = [{ ...notice, id: 50 }];
  const connected = await connectChannel(env, db, '1001', target);
  assert.equal(connected.chatId, target);
  assert.equal((await db.getState(`channel_feed:${target}`)).id, 50);
  assert.deepEqual(calls.filter((call) => call.method === 'getChatMember').map((call) => String(call.body.user_id)), ['1001', '777']);
  assert.ok(await db.getState(`channel_out:${target}:welcome`));
  assert.equal(calls.filter((call) => call.method.startsWith('send')).length, 0);
});

test('non-owner cannot connect a channel, even if they know its ID', async (t) => {
  const calls = telegramMock(t);
  const db = new FakeDb();
  await assert.rejects(connectChannel(env, db, '2002', target), /Owner access required/);
  await assert.rejects(beginChannelSetup(env, db, '2002'), /Owner access required/);
  assert.equal(calls.length, 0);
  assert.equal(db.states.size, 0);
});

test('channel setup fails when bot cannot post', async (t) => {
  telegramMock(t, { reply: (method, body) =>
    method === 'getChatMember' && String(body.user_id) === '777'
      ? { ok: true, result: { status: 'administrator', can_post_messages: false } } : undefined,
  });
  const db = new FakeDb();
  await assert.rejects(connectChannel(env, db, '1001', target), /Post Messages/);
  assert.equal(await db.getState(CONFIG), null);
});

test('channel setup fails when configured bot owner does not administer destination', async (t) => {
  telegramMock(t, { reply: (method, body) =>
    method === 'getChatMember' && String(body.user_id) === '1001'
      ? { ok: true, result: { status: 'member' } } : undefined,
  });
  const db = new FakeDb();
  await assert.rejects(connectChannel(env, db, '1001', target), /own or administer/);
  assert.equal(await db.getState(CONFIG), null);
});

test('private channel setup accepts an authentic owner forward, including photo posts', async (t) => {
  const calls = telegramMock(t);
  const db = new FakeDb();
  await beginChannelSetup(env, db, '1001', 'https://t.me/+ExampleInvite');
  const reply = await handleChannelForward(env, db, {
    chat: { id: 1001, type: 'private' }, from: { id: 1001 }, photo: [{}], caption: 'Welcome',
    forward_origin: { type: 'channel', chat: { id: Number(target), type: 'channel' } },
  });
  assert.match(reply, /Connected/);
  assert.equal((await db.getState(CONFIG)).joinUrl, 'https://t.me/+ExampleInvite');
  assert.equal(calls.filter((call) => call.method === 'sendMessage' && call.body.chat_id === target).length, 1);
});

test('owner forward alone connects the first channel, using the configured join URL', async (t) => {
  telegramMock(t);
  const db = new FakeDb();
  const reply = await handleChannelForward({ ...env, CHANNEL_JOIN_URL: 'https://t.me/+OwnerInvite' }, db, {
    chat: { id: 1001, type: 'private' }, from: { id: 1001 }, photo: [{}],
    forward_origin: { type: 'channel', chat: { id: Number(target), type: 'channel' } },
  });
  assert.match(reply, /Connected/);
  assert.equal((await db.getState(CONFIG)).joinUrl, 'https://t.me/+OwnerInvite');
});

test('a different channel cannot replace the connected one without a fresh setup command', async (t) => {
  const calls = telegramMock(t);
  const db = new FakeDb();
  await db.setState(CONFIG, config);
  const reply = await handleChannelForward(env, db, {
    chat: { id: 1001, type: 'private' }, from: { id: 1001 },
    forward_origin: { type: 'channel', chat: { id: -1009999999, type: 'channel' } },
  });
  assert.match(reply, /already connected/);
  assert.equal(calls.length, 0);
  assert.equal((await db.getState(CONFIG)).chatId, target);
});

test('public feed includes published notices but excludes private/expired/historical content', async (t) => {
  telegramMock(t);
  const db = new FakeDb();
  await db.setState(CONFIG, { ...config, connectedAt: '2026-01-01T00:00:00Z' });
  await db.setState(`channel_feed:${target}`, { id: 10 });
  db.notices = [
    notice,
    { ...notice, id: 12, kind: 'alert', title: 'Private-looking diagnostics' },
    { ...notice, id: 13, expires_at: '2020-01-01T00:00:00Z' },
    { ...notice, id: 14, created_at: '2020-01-01T00:00:00Z' },
  ];
  await runChannelFeed(env, db);
  assert.ok(await db.getState(`channel_out:${target}:notification:11`));
  for (const id of [12, 13, 14]) assert.equal(await db.getState(`channel_out:${target}:notification:${id}`), null);
  assert.equal((await db.getState(`channel_feed:${target}`)).id, 14);
});

test('channel outbox sends a poster once and persists its Telegram message ID', async (t) => {
  const calls = telegramMock(t);
  const db = new FakeDb();
  await db.setState(CONFIG, config);
  await enqueueChannel(env, db, 'notification:11', {
    html: '🎬 <b>Movie</b>', photo: 'https://image.tmdb.org/t/p/w500/example.jpg',
    keyboard: { inline_keyboard: [[{ text: 'Open', url: env.SITE_URL }]] },
  });
  await Promise.all([drainChannelOutbox(env, db), drainChannelOutbox(env, db)]);
  await drainChannelOutbox(env, db);
  const sent = calls.filter((call) => call.method === 'sendPhoto');
  assert.equal(sent.length, 1);
  assert.equal(sent[0].body.chat_id, target);
  const state = await db.getState(`channel_out:${target}:notification:11`);
  assert.equal(state.done, true);
  assert.ok(state.messageId);
});

test('failed channel posts remain queued; warnings go only to the owner', async (t) => {
  let blocked = true;
  const calls = telegramMock(t, { reply: (_method, body) =>
    blocked && body.chat_id === target ? { ok: false, error_code: 403, description: 'Forbidden' } : undefined,
  });
  const db = new FakeDb();
  await db.setState(CONFIG, config);
  await enqueueChannel(env, db, 'notification:11', { html: 'Published announcement' });
  await drainChannelOutbox(env, db);
  assert.equal((await db.getState(`channel_out:${target}:notification:11`)).done, false);
  assert.equal(calls.filter((call) => call.body.chat_id === '1001').length, 1);
  blocked = false;
  await drainChannelOutbox(env, db);
  assert.equal((await db.getState(`channel_out:${target}:notification:11`)).done, true);
});

test('disconnect stops delivery of queued posts', async (t) => {
  const calls = telegramMock(t);
  const db = new FakeDb();
  await db.setState(CONFIG, config);
  await enqueueChannel(env, db, 'notification:11', { html: 'Announcement' });
  await disconnectChannel(env, db, '1001');
  await drainChannelOutbox(env, db);
  assert.equal(calls.length, 0);
});

test('daily channel uptime contains website samples only and deduplicates by day', async (t) => {
  telegramMock(t);
  const db = new FakeDb();
  await db.setState(CONFIG, config);
  await recordChannelSiteStatus(db, false);
  await recordChannelSiteStatus(db, true);
  await channelDailyStatus(env, db);
  await channelDailyStatus(env, db);
  const rows = [...db.states].filter(([key]) => key.includes('daily-status:'));
  assert.equal(rows.length, 1);
  assert.match(rows[0][1].html, /50\.0%/);
  assert.ok(!/Supabase|token|TMDB API|database/.test(rows[0][1].html));
  const message = channelNotice(env, { ...notice, title: '<script>bad</script>', link: 'http://127.0.0.1/admin' });
  assert.ok(!message.html.includes('<script>'));
  assert.equal(message.keyboard.inline_keyboard[0][0].url, 'https://anixtv.buzz/');
});

test('public menu exposes no moderation or management commands', async (t) => {
  const calls = telegramMock(t);
  await configureCommandMenus(env);
  for (const call of calls.filter((call) => call.body.scope.type !== 'chat')) {
    assert.ok(call.body.commands.every((command) => ['start', 'help'].includes(command.command)));
  }
  const ownerMenu = calls.find((call) => call.body.scope.chat_id === '1001');
  assert.ok(ownerMenu.body.commands.some((command) => command.command === 'ban'));
  assert.ok(ownerMenu.body.commands.some((command) => command.command === 'connectchannel'));
});

test('HTTP handlers deny guessed admin commands, forged callbacks, group commands and forwarded commands', async (t) => {
  const original = globalThis.fetch;
  const dbPaths = [];
  const replies = [];
  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.telegram.org') {
      replies.push({ method: url.pathname.split('/').at(-1), body: JSON.parse(init.body) });
      return Response.json({ ok: true, result: {} });
    }
    assert.equal(url.hostname, 'supabase.test');
    dbPaths.push({ path: url.pathname, method: init.method || 'GET' });
    if (url.pathname.endsWith('/bot_processed_updates')) return Response.json([{ update_id: 1 }]);
    if (url.pathname.endsWith('/bot_state')) return Response.json([]);
    throw new Error('Unexpected access to a private table');
  };
  t.after(() => { globalThis.fetch = original; });
  let id = 1;
  const dispatch = async (body, secret = env.TELEGRAM_WEBHOOK_SECRET) => worker.fetch(new Request('http://test/telegram', {
    method: 'POST', headers: { 'x-telegram-bot-api-secret-token': secret, 'Content-Type': 'application/json' },
    body: JSON.stringify({ update_id: id++, ...body }),
  }), env);
  for (const text of ['/ban victim', '/announce Secret | Bad', '/user victim', '/releases', '/connectchannel @victim']) {
    assert.equal((await dispatch({ message: { text, chat: { id: 2002, type: 'private' }, from: { id: 2002 } } })).status, 200);
  }
  await dispatch({ message: { text: '/ban victim', chat: { id: 2002, type: 'private' }, from: { id: 1001 } } });
  await dispatch({ message: { text: '/ban victim', chat: { id: -999, type: 'group' }, from: { id: 1001 } } });
  await dispatch({ callback_query: { id: 'cb', data: 'fb:approve:1', from: { id: 2002 }, message: { chat: { id: 2002, type: 'private' } } } });
  await dispatch({ message: { text: '/ban victim', chat: { id: 1001, type: 'private' }, from: { id: 1001 },
    forward_origin: { type: 'user', sender_user: { id: 2002 } } } });
  assert.ok(dbPaths.every(({ path }) => path.endsWith('/bot_state') || path.endsWith('/bot_processed_updates')));
  assert.ok(replies.every(({ body }) => !/ADMIN_CHAT_IDS|\/ban|\/announce|db-test-only/.test(body.text || '')));
  const denied = await dispatch({ message: { text: '/ping', chat: { id: 1001, type: 'private' }, from: { id: 1001 } } }, 'wrong');
  assert.equal(denied.status, 403);
  await dispatch({ message: { text: '/ping', chat: { id: 1001, type: 'private' }, from: { id: 1001 } } });
  assert.match(replies.at(-1).body.text, /pong/);
});
