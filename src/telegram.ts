import type { Env } from './env';
import { list } from './env';

export const esc = (s: unknown) =>
  String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

export async function tg(env: Env, method: string, body: object): Promise<any> {
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  return res.json();
}

export async function send(env: Env, chatId: string | number, html: string): Promise<void> {
  const text = html.length > 3900 ? html.slice(0, 3900) + '\n…(cut)' : html;
  await tg(env, 'sendMessage', {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
}

export async function notifyAdmins(env: Env, html: string): Promise<void> {
  await Promise.allSettled(list(env.ADMIN_CHAT_IDS).map((id) => send(env, id, html)));
}

/** Sends a photo with a caption; falls back to plain text if Telegram cannot fetch the image. */
export async function sendPhotoOrText(env: Env, chatId: string | number, photoUrl: string | null, html: string): Promise<void> {
  if (photoUrl) {
    const caption = html.length > 1000 ? html.slice(0, 1000) + '…' : html;
    const r = await tg(env, 'sendPhoto', { chat_id: chatId, photo: photoUrl, caption, parse_mode: 'HTML' });
    if (r?.ok) return;
  }
  await send(env, chatId, photoUrl ? `${html}\n\n🖼 ${esc(photoUrl)}` : html);
}
