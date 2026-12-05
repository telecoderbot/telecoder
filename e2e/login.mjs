// One-time login of the test Telegram account through the user API (MTProto).
// Keeps the session in .session/session; never commit or share it, it is full
// access to the account.
//
//   node login.mjs
//
// Needs .session/telegram-api.json ({"apiId", "apiHash"} from my.telegram.org)
// and the account's phone number in $TG_PHONE. Telegram sends the login code
// to the account's own chats; put it in .session/code (read-code.mjs does that
// from the logged-in Telegram Web profile in ../demo-videos). A two-step
// password, if the account has one, goes in .session/password. Both files are
// read once and deleted.
import { TelegramClient } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { readFile, rm, writeFile } from 'node:fs/promises';

const dir = new URL('./.session/', import.meta.url).pathname;
const { apiId, apiHash } = JSON.parse(await readFile(dir + 'telegram-api.json', 'utf8'));
const phone = process.env.TG_PHONE;
if (!phone) throw new Error('Set TG_PHONE to the account\'s phone number');

/** Wait for a file to appear, return its trimmed contents and delete it. */
async function takeFile(name, label) {
  console.log(`waiting for ${label} in .session/${name}`);
  for (let i = 0; i < 600; i++) {
    const value = await readFile(dir + name, 'utf8').catch(() => null);
    if (value) { await rm(dir + name, { force: true }); return value.trim(); }
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`no ${label} within 10 minutes`);
}

const client = new TelegramClient(new StringSession(''), apiId, apiHash, { connectionRetries: 3 });
client.setLogLevel('error');
await client.start({
  phoneNumber: async () => phone,
  phoneCode: async () => { console.log('code-sent'); return takeFile('code', 'the login code'); },
  password: async () => takeFile('password', 'the two-step password'),
  onError: (err) => { console.error('login error:', err.message); },
});
const me = await client.getMe();
await writeFile(dir + 'session', client.session.save() + '\n', { mode: 0o600 });
console.log(`logged-in as user ${me.id} (${me.firstName ?? ''} ${me.lastName ?? ''})`.trim());
await client.disconnect();
process.exit(0);
