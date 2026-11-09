import type { Env } from './env';
import { list } from './env';
import { Db } from './supabase';
import { send, tg, notifyAdmins, esc } from './telegram';
import { COMMANDS, handleCommand } from './commands';
import { runHealth } from './jobs/health';
import { runReleases } from './jobs/releases';
import { runComments } from './jobs/comments';
import { runFeedback } from './jobs/feedback';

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
    await send(env, chatId, reply);
  } catch (e) {
    console.error(e);
    await send(env, chatId, `⚠️ Command failed: ${esc((e as Error).message)}`);
  }
  return new Response('ok');
}

async function hmacHex(secret: string, body: string): Promise<string> {
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body));
  return [...new Uint8Array(sig)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

// GitHub push -> Telegram ping (admins only; nothing is shown to visitors)
async function onGithub(req: Request, env: Env): Promise<Response> {
  const body = await req.text();
  const sig = (req.headers.get('x-hub-signature-256') ?? '').replace(/^sha256=/, '');
  if (!env.GITHUB_WEBHOOK_SECRET) {
    return new Response('forbidden: secret not set on bot', { status: 403 });
  }
  if (!same(sig, await hmacHex(env.GITHUB_WEBHOOK_SECRET, body))) {
    return new Response('forbidden: signature mismatch', { status: 403 });
  }
  const event = req.headers.get('x-github-event');
  if (event === 'ping') return new Response('pong');
  if (event !== 'push') return new Response('ignored');

  const p = JSON.parse(body) as any;
  const branch = String(p.ref ?? '').replace('refs/heads/', '');
  const commits: any[] = p.commits ?? [];
  if (!commits.length) return new Response('ok');
  const lines = commits.slice(0, 5).map((c) => `• ${esc(String(c.message).split('\n')[0].slice(0, 100))}`);
  const more = commits.length > 5 ? `\n…and ${commits.length - 5} more` : '';
  const text =
    `🚀 <b>Push to ${esc(p.repository?.name ?? 'repo')}</b> (${esc(branch)}) by ${esc(p.pusher?.name ?? 'someone')}\n` +
    `${lines.join('\n')}${more}\n\n` +
    `Deploy starts now. To tell visitors, send:\n<code>/update Title | Message</code>`;
  await notifyAdmins(env, text);
  return new Response('ok');
}

async function onSetup(url: URL, env: Env): Promise<Response> {
  if (!same(url.searchParams.get('key') ?? '', env.SETUP_KEY)) return new Response('forbidden', { status: 403 });
  const hook = await tg(env, 'setWebhook', {
    url: `${url.origin}/telegram`,
    secret_token: env.TELEGRAM_WEBHOOK_SECRET,
    allowed_updates: ['message'],
  });
  const cmds = await tg(env, 'setMyCommands', {
    commands: COMMANDS.map(([command, description]) => ({ command, description })),
  });
  return Response.json({ webhook: hook, commands: cmds, note: 'If both say ok:true you are done. Now message your bot on Telegram.' });
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url);
    if (req.method === 'POST' && url.pathname === '/telegram') return onTelegram(req, env);
    if (req.method === 'POST' && url.pathname === '/github') return onGithub(req, env);
    if (req.method === 'GET' && url.pathname === '/setup') return onSetup(url, env);
    if (url.pathname === '/health') return new Response('Cineverse Bot: ok');
    return new Response('Cineverse Bot', { status: 200 });
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    const db = makeDb(env);
    const guard = async (name: string, fn: () => Promise<unknown>) => {
      try {
        await fn();
      } catch (e) {
        console.error(name, e);
        // at most one error message per job per hour
        const key = `joberr:${name}`;
        const last = await db.getState<{ at: number }>(key).catch(() => null);
        if (!last || Date.now() - last.at > 3600_000) {
          await db.setState(key, { at: Date.now() }).catch(() => {});
          await notifyAdmins(env, `⚠️ Bot job <b>${esc(name)}</b> failed: ${esc((e as Error).message)}`).catch(() => {});
        }
      }
    };
    if (event.cron === '0 */6 * * *') {
      ctx.waitUntil(guard('releases', () => runReleases(env, db, true)));
    } else {
      ctx.waitUntil(Promise.all([
        guard('health', () => runHealth(env, db, true)),
        guard('comments', () => runComments(env, db)),
        guard('feedback', () => runFeedback(env, db)),
      ]));
    }
  },
};
