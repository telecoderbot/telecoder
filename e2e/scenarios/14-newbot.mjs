// /newbot: the create-a-bot button, and what the bot does with the bot it
// gets. The test account taps the button the way a Telegram app does
// (bots.createBot, then messages.sendBotRequestedPeer on the button), so
// Telegram sends the managed_bot_created message the handler waits for. Then
// the new bot is checked from outside: in instances.json with HOME_PROJECT set
// to the project, its token its own, locked to its owner, and given the
// TeleCoder icon. The test bot runs under the launcher here, as /newbot
// expects, so the new bot starts beside it; the test account then writes to
// it, first message and all, and gets the steps for its threads and a Claude
// reply from inside the sandbox.
//
// The new bot is real, so it is deleted through BotFather at the end, pass or
// fail. An account can own only so many bots.
//
// Needs Bot Management Mode on the test bot: node bot-settings.mjs "Bot Management Mode".

import { readFileSync, readdirSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { connectUser, EnvironmentError } from '../lib/user.mjs';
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

/** Wait for a line in the launcher's output, failing at once if the run was stopped. */
async function waitForLog(bot, pattern, what, timeout = 60_000) {
  const end = Date.now() + timeout;
  for (;;) {
    if (bot.refused()) throw bot.refused();
    if (pattern.test(bot.logText())) return;
    if (bot.exited()) throw new Error(`The launcher exited while waiting for ${what}`);
    if (Date.now() > end) throw new Error(`Timed out after ${timeout / 1000}s waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 500));
  }
}

export default {
  // The runner starts the test bot as the one bot in CONFIG/instances.json,
  // under dist/launcher.js, and removes the file when it stops.
  launcher: true,

  async run({ user, bot, sandbox, log }) {
    const testToken = readFileSync(path.join(SESSION, 'bot-token'), 'utf8').trim();
    const manager = await botApi(testToken, 'getMe');
    // getMe lagged hours behind the switch (2026-12-06), so the bot no longer
    // asks it first; the run tells the two apart by whether the button comes.
    log(`getMe can_manage_bots: ${manager.can_manage_bots}`);

    let created;
    let newChat;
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
      // The runner kills the launcher for any bot but the test bot; this one it may run.
      bot.allow(created.username);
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

      // The launcher sees the new entry and starts the bot, polling with the
      // token it was given and the sandbox as its project.
      await waitForLog(bot, new RegExp(`Bot started as @${created.username}\\r?\\n`), `the launcher to start @${created.username}`);
      log(`the launcher started @${created.username}`);

      // The first message anyone sends it: the one a new bot has dropped
      // before. No /dir, no /start: it should already be in the sandbox.
      newChat = await connectUser({ bot: created.username, log: (line) => log(`[@${created.username}] ${line}`) });
      newChat.autoTap(/^Yes, I trust this folder$/);
      const first = await newChat.send('Run pwd and reply with only its output.');
      await newChat.waitFor((m) => /Threads are off for this bot/.test(m.text) && m.text.includes(`@${created.username}`),
        { after: first.id, what: 'the steps to turn threads on', timeout: 60_000 });
      const reply = await newChat.waitFor((m) => m.text.includes(sandbox),
        { after: first.id, what: `a reply naming ${sandbox}`, timeout: 180_000 });
      log(`@${created.username} answered from ${sandbox}: ${reply.text.replace(/\s+/g, ' ').slice(0, 120)}`);
      passed = true;
    } finally {
      await newChat?.close();
      // Stop the launcher before the bot it runs is deleted under it. The
      // runner's own stop() after this finds it gone.
      await bot.stop();
      if (created) {
        // Its state files, by bot id, as the runner does for the test bot.
        const dir = path.join(os.homedir(), '.telecoder');
        for (const f of readdirSync(dir)) {
          if (f.endsWith(`-${created.id}.json`)) rmSync(path.join(dir, f), { force: true });
        }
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
