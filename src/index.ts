import type { Env } from './env';
import { list } from './env';
import { Db } from './supabase';
import { send, tg, notifyAdmins, esc } from './telegram';
import { COMMANDS, handleCommand } from './commands';
import { runHealth } from './jobs/health';
import { runReleases } from './jobs/releases';
import { runComments } from './jobs/comments';

const makeDb = (env: Env) => new Db(env.SUPABASE_URL.replace(/\/+$/, ''), env.SUPABASE_SERVICE_ROLE_KEY);

function same(a: string, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

async function onTelegram(req: Request, env: Env): Promise<Response> {
  if (!same(req.headers.get('x-telegram-bot-api-secret-token') ?? '', env.TELEGRAM_WEBHOOK_SECRET)) {
    return new Response('forbidden', { status: 403 });
  }
  const update = (await req.json().catch(() => null)) as any;
  const msg = update?.message;
  if (!msg?.text || !msg.chat) return new Response('ok');

  const chatId = String(msg.chat.id);
  const isAdmin = list(env.ADMIN_CHAT_IDS).includes(chatId) && msg.chat.type === 'private';
  if (!isAdmin) {
    // Lets you find your own chat id the first time you message the bot.
    await send(env, chatId, `Not authorised.\nYour chat id is <code>${esc(chatId)}</code>.\nPut it in ADMIN_CHAT_IDS to use this bot.`);
    return new Response('ok');
  }

  const m = msg.text.match(/^\/([a-zA-Z_]+)(?:@\w+)?\s*([\s\S]*)$/);
  if (!m) return new Response('ok');
  try {
    const reply = await handleCommand(env, makeDb(env), `telegram:${chatId}`, m[1].toLowerCase(), m[2].trim());
    await send(env,
