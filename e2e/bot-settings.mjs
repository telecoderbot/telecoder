// One-time: turn switches on for the test bot in BotFather's Mini App, the only
// place some of them are (Threaded Mode, Bot Management Mode). With no
// arguments it prints every switch's state and changes nothing.
//
//   node bot-settings.mjs                         # list the switches
//   node bot-settings.mjs "Bot Management Mode"   # turn one on
//
// Drives Telegram Web through the demo-videos browser profile, like create-bot.mjs.
import { readFileSync } from 'node:fs';
import { openTelegram } from '../demo-videos/lib/telegram.mjs';
import { openBotPage, turnOn } from '../demo-videos/lib/botfather.mjs';

const username = readFileSync(new URL('./.session/bot-username', import.meta.url), 'utf8').trim();
const labels = process.argv.slice(2);
const { context, page } = await openTelegram({ chat: 'BotFather' });
try {
  const app = await openBotPage(page, username);
  // turnOn with no labels only opens Bot Settings and reads the switches.
  console.log(`@${username}:`, await turnOn(page, app, labels));
} finally {
  await context.close();
}
