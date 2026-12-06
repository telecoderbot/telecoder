// One-time: create the test bot under the test account, with Threaded Mode and
// Bot Management Mode on.
// Writes the token to .session/bot-token and the username to .session/bot-username
// (the token is never printed). Drives Telegram Web through the demo-videos
// browser profile, because Threaded Mode is only in BotFather's Mini App.
import { writeFile } from 'node:fs/promises';
import { openTelegram } from '../demo-videos/lib/telegram.mjs';
import { createBot, openBotPage, turnOn } from '../demo-videos/lib/botfather.mjs';

const dir = new URL('./.session/', import.meta.url).pathname;
const { context, page } = await openTelegram({ chat: 'BotFather' });
try {
  const { username, token } = await createBot(page, {
    name: 'TeleCoder Test',
    usernames: ['telecoder_e2e_bot', 'telecoder_e2e_test_bot', 'telecoder_itest_bot', 'tc_e2e_runner_bot'],
  });
  await writeFile(dir + 'bot-token', token + '\n', { mode: 0o600 });
  await writeFile(dir + 'bot-username', username + '\n');
  console.log('created @' + username);
  const app = await openBotPage(page, username);
  const state = await turnOn(page, app, ['Threaded Mode', 'Bot Management Mode']);
  console.log(state);
} finally {
  await context.close();
}
