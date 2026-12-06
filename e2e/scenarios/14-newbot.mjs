// /newbot: the create-a-bot button, and what the bot does with the bot it
// gets. The test account taps the button the way a Telegram app does
// (bots.createBot, then messages.sendBotRequestedPeer on the button), so
// Telegram sends the managed_bot_created message the handler waits for. Then
// the new bot is checked from outside: in instances.json with HOME_PROJECT set
// to the project, its token its own, locked to its owner, and given the
// TeleCoder icon. No launcher runs here, so it isn't started; HOME_PROJECT
// itself is what every scenario's bot runs with.
//
// The new bot is real, so it is deleted through BotFather at the end, pass or
// fail. An account can own only so many bots.
//
// Needs Bot Management Mode on the test bot: node bot-settings.mjs "Bot Management Mode".

import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { EnvironmentError } from '../lib/user.mjs';
import { CONFIG, SESSION, USER_ID } from '../lib/paths.mjs';

const INSTANCES = path.join(CONFIG, 'instances.json');

async function botApi(token, method, params = {}) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(params),
  }).then((r) => r.json());
  if (!res.ok) throw new Error(`${method}: ${res.description}`);
  return res.result;
}

/** Delete a bot the test account owns, in its chat with BotFather. */
async function deleteViaBotFather(client, username, log) {
  const peer = await client.resolvePeer('BotFather');
  const [last] = await client.getHistory(peer, { limit: 1 });
  let after = last?.id ?? 0;
  async function ask(text, want) {
    await client.sendText(peer, text);
    const end = Date.now() + 30_000;
    while (Date.now() < end) {
      await new Promise((r) => setTimeout(r, 1000));
      const [m] = await client.getHistory(peer, { limit: 1 });
      if (m && m.id > after && !m.isOutgoing) {
        after = m.id;
        if (!want.test(m.text)) throw new Error(`BotFather answered "${text}" with: ${m.text.slice(0, 200)}`);
        return m.text;
      }
    }
    throw new Error(`BotFather didn't answer "${text}"`);
  }
  await ask('/deletebot', /choose a bot/i);
  const confirm = await ask(`@${username}`, /Yes, I am totally sure/);
  await ask(confirm.match(/Yes, I am totally sure\.?/)[0], /done|gone|deleted/i);
  log(`deleted @${username} through BotFather`);
}

export default {
  async run({ user, sandbox, log }) {
    const testToken = readFileSync(path.join(SESSION, 'bot-token'), 'utf8').trim();
    const manager = await botApi(testToken, 'getMe');
    // getMe lagged hours behind the switch (2026-12-06), so the bot no longer
    // asks it first; the run tells the two apart by whether the button comes.
    log(`getMe can_manage_bots: ${manager.can_manage_bots}`);
    // The launcher's file, which a bot started on its own doesn't have. It
    // lists the bot itself, as the launcher's always does.
    writeFileSync(INSTANCES, JSON.stringify({ instances: [{ name: 'TeleCoder Test', token: testToken }] }, null, 2) + '\n', { mode: 0o600 });

    let created;
    let passed = false;
    try {
      const asked = await user.send(`/newbot ${path.basename(sandbox)}`);
      const offer = await user.waitFor((m) => /Tap the button to create a bot for|can't create bots|couldn't be sent/.test(m.text),
        { after: asked.id, what: 'the create-a-bot button', timeout: 30_000 });
      if (/can't create bots/.test(offer.text)) {
        throw new EnvironmentError('Bot Management Mode is off for the test bot: node bot-settings.mjs "Bot Management Mode"');
      }
      const markup = offer.raw.raw.replyMarkup;
      // Layer 22x: a keyboardButton whose type says what it asks for.
      const pressed = markup?._ === 'replyKeyboardMarkup'
        ? markup.rows.flatMap((r) => r.buttons).find((b) => b.type?._ === 'buttonTypeRequestPeer')
        : undefined;
      const button = pressed?.type;
      if (!button || button.peerType?._ !== 'requestPeerTypeCreateBot') {
        throw new Error(`No create-a-bot button: ${JSON.stringify(markup)}`);
      }
      const { suggestedName, suggestedUsername } = button.peerType;
      log(`button "${pressed.text}": ${suggestedName} / @${suggestedUsername}`);
      if (suggestedName !== 'TeleCoder — sandbox' || suggestedUsername !== 'sandbox_telecoder_bot') {
        throw new Error(`Unexpected suggestions: ${suggestedName} / ${suggestedUsername}`);
      }

      // What a Telegram app does once its user confirms the creation screen.
      // A username of our own: the suggested one may be taken.
      const username = `tc_e2e_${Date.now().toString(36)}_bot`;
      // Telegram allows only a few bots a minute; a rerun soon after may have to wait.
      created = await user.client.call({
        _: 'bots.createBot',
        name: 'TeleCoder e2e newbot',
        username,
        managerId: await user.client.resolveUser(manager.id),
      }).catch((err) => {
        if (/FLOOD_WAIT/.test(err.message)) throw new EnvironmentError(`Telegram limits bot creation: ${err.message}`);
        throw err;
      });
      created.username ??= username;
      log(`created @${created.username} (${created.id})`);
      await user.client.call({
        _: 'messages.sendBotRequestedPeer',
        peer: await user.client.resolvePeer(manager.id),
        msgId: offer.id,
        buttonId: button.buttonId,
        requestedPeers: [{ _: 'inputPeerUser', userId: created.id, accessHash: created.accessHash }],
      });

      const done = await user.waitFor((m) => /^(✅|❌)/.test(m.text) && m.text.includes(created.username),
        { after: offer.id, what: 'the bot taking the new bot', timeout: 60_000 });
      if (!/^✅/.test(done.text) || !/set up for sandbox/.test(done.text)) throw new Error(`Not set up: ${done.text}`);
      if (/Couldn't restrict/.test(done.text)) throw new Error(`Access not locked: ${done.text}`);

      // instances.json: the new bot, with the sandbox as its home project.
      const entry = JSON.parse(readFileSync(INSTANCES, 'utf8')).instances
        .find((i) => i.token?.startsWith(`${created.id}:`));
      if (!entry) throw new Error('The new bot isn\'t in instances.json');
      if (entry.overrides?.HOME_PROJECT !== sandbox) throw new Error(`HOME_PROJECT is ${entry.overrides?.HOME_PROJECT}, not ${sandbox}`);
      log(`instances.json: "${entry.name}" with HOME_PROJECT ${entry.overrides.HOME_PROJECT}`);

      // Its token is its own, it is locked to the test account, and it has the icon.
      const me = await botApi(entry.token, 'getMe');
      if (me.username !== created.username) throw new Error(`The token is @${me.username}'s, not @${created.username}'s`);
      const access = await botApi(testToken, 'getManagedBotAccessSettings', { user_id: created.id });
      // The owner (the test account, which created it) always has access and
      // isn't listed among added_users; nobody else may be.
      const others = (access.added_users ?? []).filter((u) => u.id !== USER_ID);
      if (!access.is_access_restricted || others.length) {
        throw new Error(`Not locked to the test account: ${JSON.stringify(access)}`);
      }
      const photos = await botApi(testToken, 'getUserProfilePhotos', { user_id: created.id, limit: 1 });
      if (!photos.total_count) throw new Error('The new bot has no profile photo');
      log('token, access lock and icon check out');
      passed = true;
    } finally {
      if (existsSync(INSTANCES)) rmSync(INSTANCES);
      if (created) {
        try {
          await deleteViaBotFather(user.client, created.username, log);
        } catch (err) {
          log(`✗ @${created.username} is left over, delete it in BotFather: ${err.message}`);
          // Only when nothing else failed: the first failure is the one to see.
          if (passed) throw err;
        }
      }
    }
  },
};
