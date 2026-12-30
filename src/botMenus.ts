import type { Env } from './env.ts';
import { list } from './env.ts';
import { tg } from './telegram.ts';
import { COMMANDS } from './commands.ts';

export async function configureCommandMenus(env: Env): Promise<void> {
  const publicCommands = [
    { command: 'start', description: 'About AnixTV updates' },
    { command: 'help', description: 'Where to follow AnixTV updates' },
  ];
  const set = async (scope: object, commands: object[]) => {
    const result = await tg(env, 'setMyCommands', { scope, commands });
    if (!result?.ok) throw new Error('Telegram command menu configuration failed');
  };
  await set({ type: 'default' }, publicCommands);
  await set({ type: 'all_private_chats' }, publicCommands);
  await set({ type: 'all_group_chats' }, []);
  for (const chatId of new Set(list(env.ADMIN_CHAT_IDS))) {
    await set({ type: 'chat', chat_id: chatId },
      COMMANDS.map(([command, description]) => ({ command, description: description.slice(0, 256) })));
  }
}
