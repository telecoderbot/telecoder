// The test account, through Telegram's user API (GramJS). It talks to the bot
// the way a person does, and reads what comes back as data: text, buttons,
// threads, files.
//
// The bot streams its replies by editing messages, so this keeps its own copy
// of the chat, refreshed by polling the history: a wait sees each message as it
// is now, edits included.
import { TelegramClient, Api } from 'telegram';
import { StringSession } from 'telegram/sessions/index.js';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SESSION } from './paths.mjs';

const POLL_MS = 1200;

/** Plain, comparable view of a message. */
function view(m) {
  const rows = m.replyMarkup?.rows ?? [];
  return {
    id: m.id,
    out: Boolean(m.out),
    date: m.date,
    edited: m.editDate ?? null,
    text: m.message ?? '',
    // Thread (topic) the message is in, when the chat has threads.
    thread: m.replyTo?.forumTopic ? (m.replyTo.replyToTopId ?? m.replyTo.replyToMsgId) : null,
    buttons: rows.map((r) => r.buttons.map((b) => ({
      text: b.text,
      data: b.data ? Buffer.from(b.data).toString() : null,
      url: b.url ?? null,
    }))),
    file: m.media ? (m.file?.name ?? m.media.className) : null,
    raw: m,
  };
}

const buttonList = (v) => v.buttons.flat();

/** Something about the machine, not the code, kept a scenario from running. */
export class EnvironmentError extends Error {}
const matches = (s, p) => (p instanceof RegExp ? p.test(s) : s === p);

export async function connectUser({ bot, log = () => {} }) {
  const { apiId, apiHash } = JSON.parse(readFileSync(path.join(SESSION, 'telegram-api.json'), 'utf8'));
  const session = new StringSession(readFileSync(path.join(SESSION, 'session'), 'utf8').trim());
  const client = new TelegramClient(session, apiId, apiHash, { connectionRetries: 5 });
  client.setLogLevel('error');
  await client.connect();
  const peer = await client.getInputEntity(bot);

  /** Every message seen this run, by id, newest state. Also the transcript. */
  const seen = new Map();
  let floor = 0; // messages at or below this id predate the run
  // Buttons pressed whenever they show up (setup questions no scenario is about).
  const autoTaps = [];
  const autoTapped = new Set();

  async function refresh(limit = 40) {
    const msgs = await client.getMessages(peer, { limit });
    for (const m of msgs) {
      if (m.id <= floor) continue;
      const v = view(m);
      const before = seen.get(m.id);
      if (!before || before.text !== v.text || JSON.stringify(before.buttons) !== JSON.stringify(v.buttons)) {
        log(`${v.out ? '→' : '←'} #${v.id}${v.thread ? ` [t${v.thread}]` : ''} ${v.text.replace(/\s+/g, ' ').slice(0, 160)}${
          buttonList(v).length ? `  [${buttonList(v).map((b) => b.text).join(' | ')}]` : ''}${v.file ? `  (file: ${v.file})` : ''}`);
      }
      seen.set(m.id, v);
    }
    for (const v of api.messages()) {
      if (!v.out && /^🧠 Memory is tight/.test(v.text)) {
        throw new EnvironmentError('the bot\'s memory guard held the message: this machine is short of memory right now. ' + v.text.split('\n')[1]);
      }
      if (v.out || autoTapped.has(v.id)) continue;
      const pattern = autoTaps.find((p) => buttonList(v).some((b) => matches(b.text, p)));
      if (!pattern) continue;
      autoTapped.add(v.id);
      await api.tap(v, pattern);
    }
  }

  // Start from now: whatever is already in the chat is not this run's.
  const [latest] = await client.getMessages(peer, { limit: 1 });
  floor = latest?.id ?? 0;

  const api = {
    client,
    peer,
    /** Press a button matching `pattern` whenever one appears, from now on. */
    autoTap(pattern) { autoTaps.push(pattern); },

    /** The messages seen so far, oldest first. */
    messages: () => [...seen.values()].sort((a, b) => a.id - b.id),

    /** Send a text message, at the chat's top level or into a thread. Returns its view. */
    async send(text, { thread } = {}) {
      const m = await client.sendMessage(peer, { message: text, ...(thread ? { replyTo: thread } : {}) });
      await refresh();
      return seen.get(m.id) ?? view(m);
    },

    /** Send a file with an optional caption. */
    async sendFile(file, { caption = '', thread, forceDocument = false } = {}) {
      const m = await client.sendFile(peer, { file, caption, forceDocument, ...(thread ? { replyTo: thread } : {}) });
      await refresh();
      return seen.get(m.id) ?? view(m);
    },

    /**
     * Wait until a message from the bot satisfies `test`, and return it.
     * `after` (a message id) skips anything older.
     */
    async waitFor(test, { after = 0, timeout = 180_000, what = 'a matching message' } = {}) {
      const end = Date.now() + timeout;
      for (;;) {
        await refresh();
        const hit = api.messages().find((v) => !v.out && v.id > after && test(v));
        if (hit) return hit;
        if (Date.now() > end) throw new Error(`Timed out after ${timeout / 1000}s waiting for ${what}`);
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
    },

    /** Wait for a bot message with a button whose text matches. */
    waitForButton(pattern, opts = {}) {
      return api.waitFor((v) => buttonList(v).some((b) => matches(b.text, pattern)), { what: `a button ${pattern}`, ...opts });
    },

    /**
     * Wait until the bot has gone quiet: no new or changed bot message for
     * `quietMs`, after at least one arrived past `after`.
     */
    async waitForQuiet({ after = 0, quietMs = 8000, timeout = 300_000 } = {}) {
      const end = Date.now() + timeout;
      let last = '';
      let since = Date.now();
      for (;;) {
        await refresh();
        const mine = api.messages().filter((v) => !v.out && v.id > after);
        const sig = JSON.stringify(mine.map((v) => [v.id, v.text, v.buttons]));
        if (sig !== last) { last = sig; since = Date.now(); }
        if (mine.length && Date.now() - since >= quietMs) return mine;
        if (Date.now() > end) throw new Error(`The bot didn't settle within ${timeout / 1000}s`);
        await new Promise((r) => setTimeout(r, POLL_MS));
      }
    },

    /**
     * Wait for Claude's reply to be finished: the bot puts a 🌱 Branch button
     * on a reply once its turn is over.
     */
    waitForReply(opts = {}) {
      return api.waitForButton(/Branch$/, { what: 'a finished reply (🌱 Branch)', ...opts });
    },

    /**
     * Press an inline button on a message: found by its text (string or
     * RegExp), or by a function of { text, data } for buttons told apart by
     * their callback data.
     */
    async tap(message, pattern) {
      const pick = typeof pattern === 'function' ? pattern : (b) => matches(b.text, pattern);
      const button = buttonList(message).find(pick);
      if (!button) throw new Error(`No button ${pattern} on #${message.id}: ${buttonList(message).map((b) => b.text).join(' | ')}`);
      if (!button.data) throw new Error(`Button "${button.text}" is a link, not a callback`);
      log(`⏺ tap "${button.text}" on #${message.id}`);
      try {
        await client.invoke(new Api.messages.GetBotCallbackAnswer({ peer, msgId: message.id, data: Buffer.from(button.data) }));
      } catch (err) {
        // The bot answers the callback after it has acted, sometimes later than
        // Telegram waits. The press itself still went through.
        if (!/BOT_RESPONSE_TIMEOUT|Timeout/i.test(err.message)) throw err;
      }
      await refresh();
    },

    /** The newest state of a message seen before. */
    async latest(message) {
      await refresh();
      return seen.get(message.id) ?? message;
    },

    /** Download a message's file to `dest`; returns the path. */
    async download(message, dest) {
      // To a buffer first: with outputFile, GramJS can resolve before the file is flushed.
      const data = await client.downloadMedia(message.raw, {});
      writeFileSync(dest, data);
      return dest;
    },

    async close() {
      await client.disconnect();
      await client.destroy().catch(() => {});
    },
  };
  return api;
}

export { buttonList };
