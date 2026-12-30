import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  LIVE_TARGET_KEY,
  buildLiveStatusText,
  startLiveStatus,
  runLiveStatus,
  stopLiveStatus,
} from '../src/jobs/liveStatus.ts';
import { handleCommand } from '../src/commands.ts';

const PRESENCE_URL = 'http://gateway.internal/internal/presence';

function makeEnv(extra = {}) {
  return {
    SITE_URL: 'https://anixtv.buzz',
    SUPABASE_URL: 'https://supabase.test',
    ADMIN_CHAT_IDS: '1001',
    TELEGRAM_BOT_TOKEN: 'test-only',
    TELEGRAM_WEBHOOK_SECRET: 'webhook-test-only',
    SUPABASE_SERVICE_ROLE_KEY: 'db-test-only',
    PRESENCE_STATS_URL: PRESENCE_URL,
    PRESENCE_STATS_SECRET: 'presence-secret',
    ...extra,
  };
}

class FakeDb {
  states = new Map();
  async getState(key) { return structuredClone(this.states.get(key) ?? null); }
  async setState(key, value) { this.states.set(key, structuredClone(value)); }
  async audit() {}
}

function mockNetwork(t, { live = 0, editReply } = {}) {
  const original = globalThis.fetch;
  const state = { live, editReply, presenceDown: false };
  const calls = [];
  let nextMessageId = 500;

  globalThis.fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    if (url.href === PRESENCE_URL) {
      if (state.presenceDown) throw new Error('connect ECONNREFUSED');
      assert.equal(init.headers?.['x-presence-secret'], 'presence-secret');
      return Response.json({
        ok: true,
        live: state.live,
        windowSeconds: 30,
        checkedAt: '2026-12-30T12:00:00.000Z',
      });
    }
    assert.equal(url.hostname, 'api.telegram.org');
    const method = url.pathname.split('/').at(-1);
    const body = JSON.parse(init.body);
    calls.push({ method, body });
    if (method === 'sendMessage') {
      nextMessageId += 1;
      return Response.json({ ok: true, result: { message_id: nextMessageId } });
    }
    if (method === 'editMessageText') {
      if (state.editReply) return Response.json(state.editReply, { status: state.editReply.ok ? 200 : 400 });
      return Response.json({ ok: true, result: { message_id: body.message_id } });
    }
    return Response.json({ ok: true, result: {} });
  };
  t.after(() => { globalThis.fetch = original; });
  return { calls, state };
}

test('live status text shows count, peak, online state and IST time', () => {
  const now = new Date('2026-12-30T12:00:00.000Z');
  const text = buildLiveStatusText(
    { live: 7, windowSeconds: 30, checkedAt: now.toISOString() },
    9,
    now,
  );
  assert.match(text, /Live users now: <b>7<\/b>/);
  assert.match(text, /Peak today: <b>9<\/b>/);
  assert.match(text, /Website: <b>Online<\/b>/);
  assert.match(text, /17:30:00 IST/);
  assert.match(text, /every 5 seconds/);

  const waiting = buildLiveStatusText(null, 0, now);
  assert.match(waiting, /Live users now: <b>—<\/b>/);
  assert.match(waiting, /Waiting for site data/);
});

test('/live starts, refreshes and stops a single private status message', async (t) => {
  const { calls, state } = mockNetwork(t, { live: 4 });
  const db = new FakeDb();
  const env = makeEnv();

  const started = await startLiveStatus(env, db, '1001');
  assert.equal(started.reused, false);
  assert.equal(calls.filter((call) => call.method === 'sendMessage').length, 1);
  const sent = calls.find((call) => call.method === 'sendMessage');
  assert.equal(sent.body.chat_id, '1001');
  assert.equal(sent.body.parse_mode, 'HTML');
  assert.match(sent.body.text, /Live users now: <b>4<\/b>/);
  const target = await db.getState(LIVE_TARGET_KEY);
  assert.equal(target.enabled, true);
  assert.equal(target.messageId, 501);
  assert.equal(target.peak, 4);

  state.live = 11;
  assert.equal(await runLiveStatus(env, db), 'updated');
  const edit = calls.filter((call) => call.method === 'editMessageText').at(-1);
  assert.equal(edit.body.chat_id, '1001');
  assert.equal(edit.body.message_id, 501);
  assert.match(edit.body.text, /Live users now: <b>11<\/b>/);
  assert.match(edit.body.text, /Peak today: <b>11<\/b>/);
  assert.equal((await db.getState(LIVE_TARGET_KEY)).peak, 11);

  state.live = 3;
  assert.equal(await runLiveStatus(env, db), 'updated');
  const lower = calls.filter((call) => call.method === 'editMessageText').at(-1);
  assert.match(lower.body.text, /Live users now: <b>3<\/b>/);
  assert.match(lower.body.text, /Peak today: <b>11<\/b>/);
  assert.equal((await db.getState(LIVE_TARGET_KEY)).peak, 11);

  const reused = await startLiveStatus(env, db, '1001');
  assert.equal(reused.reused, true);
  assert.equal(calls.filter((call) => call.method === 'sendMessage').length, 1);

  assert.equal(await stopLiveStatus(env, db), 'stopped');
  const stopped = calls.filter((call) => call.method === 'editMessageText').at(-1);
  assert.match(stopped.body.text, /Live site status stopped/);
  assert.equal((await db.getState(LIVE_TARGET_KEY)).enabled, false);
  assert.equal(await runLiveStatus(env, db), 'skipped');
  assert.equal(await stopLiveStatus(env, db), 'inactive');
});

test('deleted live status message disables the panel instead of spamming Telegram', async (t) => {
  const { calls } = mockNetwork(t, {
    live: 2,
    editReply: { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' },
  });
  const db = new FakeDb();
  const env = makeEnv();
  await db.setState(LIVE_TARGET_KEY, {
    chatId: '1001', messageId: 777, enabled: true,
    startedAt: '2026-12-30T10:00:00.000Z', peakDate: '2026-12-30', peak: 5,
  });

  assert.equal(await runLiveStatus(env, db), 'disabled');
  assert.equal(calls.filter((call) => call.method === 'sendMessage').length, 0);
  assert.equal((await db.getState(LIVE_TARGET_KEY)).enabled, false);
  assert.equal(await runLiveStatus(env, db), 'skipped');
});

test('an unchanged Telegram edit counts as a successful refresh, not a duplicate panel', async (t) => {
  const { calls } = mockNetwork(t, {
    live: 6,
    editReply: { ok: false, error_code: 400, description: 'Bad Request: message is not modified' },
  });
  const db = new FakeDb();
  const env = makeEnv();
  const first = await startLiveStatus(env, db, '1001');
  assert.equal(first.reused, false);
  assert.equal(first.target.messageId, 501);

  const again = await startLiveStatus(env, db, '1001');
  assert.equal(again.reused, true);
  assert.equal(again.target.messageId, 501);
  assert.equal(calls.filter((call) => call.method === 'sendMessage').length, 1);
  assert.equal((await db.getState(LIVE_TARGET_KEY)).enabled, true);
  assert.equal(await runLiveStatus(env, db), 'updated');
});

test('auto mode starts the panel on its own, recreates deleted messages, and respects /live off', async (t) => {
  const { calls, state } = mockNetwork(t, { live: 3 });
  const db = new FakeDb();
  const env = makeEnv({ LIVE_STATUS_AUTO: 'true' });

  assert.equal(await runLiveStatus(env, db), 'updated');
  assert.equal(calls.filter((call) => call.method === 'sendMessage').length, 1);
  let target = await db.getState(LIVE_TARGET_KEY);
  assert.equal(target.enabled, true);
  assert.equal(target.chatId, '1001');
  assert.equal(target.messageId, 501);

  // Message deleted in Telegram: next tick recreates a fresh panel.
  state.editReply = { ok: false, error_code: 400, description: 'Bad Request: message to edit not found' };
  assert.equal(await runLiveStatus(env, db), 'disabled');
  target = await db.getState(LIVE_TARGET_KEY);
  assert.equal(target.enabled, false);
  assert.equal(target.autoDisabled, false);

  state.editReply = undefined;
  assert.equal(await runLiveStatus(env, db), 'updated');
  assert.equal(calls.filter((call) => call.method === 'sendMessage').length, 2);
  target = await db.getState(LIVE_TARGET_KEY);
  assert.equal(target.enabled, true);
  assert.equal(target.messageId, 502);

  // /live off is explicit: auto mode must not restart it by itself.
  assert.equal(await stopLiveStatus(env, db), 'stopped');
  assert.equal((await db.getState(LIVE_TARGET_KEY)).autoDisabled, true);
  assert.equal(await runLiveStatus(env, db), 'skipped');
  assert.equal(calls.filter((call) => call.method === 'sendMessage').length, 2);

  // /live turns auto mode back on with a fresh panel.
  const started = await startLiveStatus(env, db, '1001');
  assert.equal(started.reused, false);
  assert.equal(calls.filter((call) => call.method === 'sendMessage').length, 3);
  assert.equal((await db.getState(LIVE_TARGET_KEY)).enabled, true);
  assert.equal((await db.getState(LIVE_TARGET_KEY)).autoDisabled, undefined);
});

test('auto mode stays idle when presence tracking is not configured', async (t) => {
  const { calls } = mockNetwork(t, { live: 2 });
  const db = new FakeDb();
  const env = makeEnv({
    LIVE_STATUS_AUTO: 'true',
    PRESENCE_STATS_URL: undefined,
    PRESENCE_STATS_SECRET: undefined,
  });
  assert.equal(await runLiveStatus(env, db), 'skipped');
  assert.equal(calls.filter((call) => call.method === 'sendMessage').length, 0);
  assert.equal(await db.getState(LIVE_TARGET_KEY), null);
});

test('temporary gateway outage keeps editing with a waiting state instead of crashing', async (t) => {
  const { calls, state } = mockNetwork(t, { live: 5 });
  const db = new FakeDb();
  const env = makeEnv();
  await startLiveStatus(env, db, '1001');
  state.presenceDown = true;

  assert.equal(await runLiveStatus(env, db), 'updated');
  const edit = calls.filter((call) => call.method === 'editMessageText').at(-1);
  assert.match(edit.body.text, /Live users now: <b>—<\/b>/);
  assert.match(edit.body.text, /Waiting for site data/);
  assert.equal((await db.getState(LIVE_TARGET_KEY)).peak, 5);
});

test('/live reports configuration status and usage from the private command handler', async () => {
  const db = new FakeDb();
  const unconfigured = makeEnv({ PRESENCE_STATS_URL: undefined, PRESENCE_STATS_SECRET: undefined });
  assert.match(
    await handleCommand(unconfigured, db, 'telegram:1001', 'live', ''),
    /not configured/,
  );
  assert.match(
    await handleCommand(makeEnv(), db, 'telegram:1001', 'live', 'off'),
    /not active/,
  );
  assert.match(
    await handleCommand(makeEnv(), db, 'telegram:1001', 'live', 'weird'),
    /Usage/,
  );
});
