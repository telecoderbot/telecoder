// The test account, through Telegram's user API (mtcute). It talks to the bot
// the way a person does, and reads what comes back as data: text, buttons,
// threads, files.
//
// The bot streams its replies by editing messages, so this keeps its own copy
// of the chat, refreshed by polling the history: a wait sees each message as it
// is now, edits included.
//
// mtcute rather than GramJS: GramJS stopped at API layer 198, before bots could
// have threads in private chats, so it can neither open one nor tell which
// thread a message is in.
import { TelegramClient, MemoryStorage, InputMedia, networkMiddlewares } from '@mtcute/node';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { SESSION, USER_ID } from './paths.mjs';

const POLL_MS = 1200;
/** The memory guard's button that waits until a Claude fits. */
const GUARD_WAIT = '⏳ Wait for room';

/** Plain, comparable view of a message. */
function view(m) {
  const raw = m.raw;
  const rows = raw.replyMarkup?._ === 'replyInlineMarkup' ? raw.replyMarkup.rows : [];
  return {
    id: m.id,
    out: m.isOutgoing,
    date: m.date,
    edited: m.editDate,
    text: m.text ?? '',
    // The thread (topic) the message is in: its id in the account's ID space,
    // which is what replies and Bot API's message_thread_id use.
    thread: m.isTopicMessage ? (m.replyToMessage?.threadId ?? null) : null,
    service: raw._ === 'messageService' ? raw.action._ : null,
    // Since layer 22x a button is keyboardInlineButton { text, type }, the kind
    // and its callback data or URL in `type`.
    buttons: rows.map((r) => r.buttons.map((b) => {
      const t = b.type ?? b;
      return { text: b.text, data: t.data ? Buffer.from(t.data).toString() : null, url: t.url ?? null };
    })),
    file: m.media ? (m.media.fileName ?? m.media.type) : null,
    // Emoji reactions on the message, such as the bot's 👌 on a typed answer.
    reactions: (raw.reactions?.results ?? []).map((r) => r.reaction?.emoticon).filter(Boolean),
    raw: m,
  };
}

const buttonList = (v) => v.buttons.flat();

/** The line under each turn. The model that says there what the turn was about may repeat the prompt, or answer it. */
export const isStatusLine = (v) => /(^|\n)📁 /.test(v.text);

/** Something about the machine, not the code, kept a scenario from running. */
export class EnvironmentError extends Error {}
const matches = (s, p) => (p instanceof RegExp ? p.test(s) : s === p);

/** A client logged in as the test account, from .session/session. */
export async function connectClient() {
  const { apiId, apiHash } = JSON.parse(readFileSync(path.join(SESSION, 'telegram-api.json'), 'utf8'));
  const client = new TelegramClient({
    apiId, apiHash, storage: new MemoryStorage(), logLevel: 1,
    // Polling the history for a run or two in a row can earn a flood wait of
    // some seconds; sit it out rather than fail the scenario (mtcute's own
    // limit is 10 s).
    network: { middlewares: networkMiddlewares.basic({ floodWaiter: { maxWait: 120_000 } }) },
  });
  await client.importSession(readFileSync(path.join(SESSION, 'session'), 'utf8').trim());
  await client.connect();
  return client;
}

/**
 * Delete every thread in the account's chat with the test bot, messages and
 * all. `botId` is the id from the test bot's token: any other chat is refused.
 * Returns how many went.
 */
export async function clearThreads({ bot, botId }) {
  const client = await connectClient();
  try {
    const peer = await client.resolvePeer(bot);
    if (peer._ !== 'inputPeerUser' || String(peer.userId) !== String(botId)) {
      throw new Error(`@${bot} isn't the test bot (${botId}): not deleting its threads`);
    }
    // The whole list first: deleting while paging through it would skip some.
    const ids = [];
    for await (const topic of client.iterForumTopics(peer)) ids.push(topic.id);
    for (const topMsgId of ids) {
      // Telegram deletes a long thread in parts: `offset` says there is more.
      let res;
      do res = await client.call({ _: 'messages.deleteTopicHistory', peer, topMsgId });
      while (res.offset > 0);
    }
    return ids.length;
  } finally {
    await client.destroy().catch(() => {});
  }
}

export async function connectUser({ bot, log = () => {} }) {
  const client = await connectClient();
  const peer = await client.resolvePeer(bot);

  /** Every message seen this run, by id, newest state. Also the transcript. */
  const seen = new Map();
  let floor = 0; // messages at or below this id predate the run
  // Buttons pressed whenever they show up (setup questions no scenario is about).
  const autoTaps = [];
  const autoTapped = new Set();
  // Messages the memory guard held, by the id of its question.
  const guardHeld = new Set();

  async function refresh(limit = 40) {
    const msgs = await client.getHistory(peer, { limit });
    for (const m of msgs) {
      if (m.id <= floor) continue;
      const v = view(m);
      const before = seen.get(m.id);
      if (!before || before.text !== v.text || JSON.stringify(before.buttons) !== JSON.stringify(v.buttons)) {
        const body = v.service ? `(${v.service})` : v.text.replace(/\s+/g, ' ').slice(0, 160);
        log(`${v.out ? '→' : '←'} #${v.id}${v.thread ? ` [t${v.thread}]` : ''} ${body}${
          buttonList(v).length ? `  [${buttonList(v).map((b) => b.text).join(' | ')}]` : ''}${v.file ? `  (file: ${v.file})` : ''}`);
      }
      seen.set(m.id, v);
    }
    for (const v of api.messages()) {
      // The memory guard holds a message while the machine is short: wait
      // for room, as a user would. Only when the wait runs out (it asks
      // again) is the run off, and that's the machine's doing, not the bot's.
      if (!v.out && /^🧠 Memory is tight/.test(v.text)) {
        guardHeld.add(v.id);
        if (/didn't come/.test(v.text)) {
          throw new EnvironmentError('the bot\'s memory guard held a message and room never came: this machine is short of memory right now. ' + v.text.split('\n')[1]);
        }
        if (!autoTapped.has(v.id) && buttonList(v).some((b) => b.text === GUARD_WAIT)) {
          autoTapped.add(v.id);
          log(`⏺ memory guard: ${v.text.split('\n')[1]}`);
          await api.tap(v, GUARD_WAIT);
        }
        continue;
      }
      if (v.out || autoTapped.has(v.id)) continue;
      const pattern = autoTaps.find((p) => buttonList(v).some((b) => matches(b.text, p)));
      if (!pattern) continue;
      autoTapped.add(v.id);
      await api.tap(v, pattern).catch((err) => {
        // Something else answered it a moment ago, and its buttons went.
        if (!/MESSAGE_ID_INVALID|DATA_INVALID/.test(err.message)) throw err;
        log(`⏺ that button on #${v.id} was gone already`);
      });
    }
  }

  // Start from now: whatever is already in the chat is not this run's.
  const [latest] = await client.getHistory(peer, { limit: 1 });
  floor = latest?.id ?? 0;

  const api = {
    client,
    peer,
    /** Press a button matching `pattern` whenever one appears, from now on. */
    autoTap(pattern) { autoTaps.push(pattern); },

    /** The messages seen so far, oldest first. */
    messages: () => [...seen.values()].sort((a, b) => a.id - b.id),

    /**
     * Send a text message, at the chat's top level or into a thread, and as a
     * reply to `replyTo` (a message id) if given. Returns its view.
     */
    async send(text, { thread, replyTo } = {}) {
      const m = await client.sendText(peer, text, { ...(thread ? { threadId: thread } : {}), ...(replyTo ? { replyTo } : {}) });
      await refresh();
      return seen.get(m.id) ?? view(m);
    },

    /** Send a file with an optional caption. */
    async sendFile(file, { caption = '', thread, forceDocument = false } = {}) {
      const input = forceDocument ? InputMedia.document(`file:${file}`, { caption }) : InputMedia.auto(`file:${file}`, { caption });
      const m = await client.sendMedia(peer, input, thread ? { threadId: thread } : {});
      await refresh();
      return seen.get(m.id) ?? view(m);
    },

    /**
     * Send files one message each, with nothing tying them together, the
     * caption on the last: what Telegram Desktop does with "Group items" off.
     * Returns the messages' views.
     */
    async sendFilesUngrouped(files, { caption = '', thread } = {}) {
      const sent = [];
      for (const [i, f] of files.entries()) {
        const input = InputMedia.document(`file:${f}`, i === files.length - 1 && caption ? { caption } : {});
        sent.push(await client.sendMedia(peer, input, thread ? { threadId: thread } : {}));
      }
      await refresh();
      return sent.map((m) => seen.get(m.id) ?? view(m));
    },

    /**
     * Send files together as one album, the caption on the first. `kind` is
     * 'document' for files, 'photo' for pictures. Returns the parts' views.
     */
    async sendAlbum(files, { caption = '', thread, kind = 'document' } = {}) {
      const make = kind === 'photo' ? InputMedia.photo : InputMedia.document;
      const media = files.map((f, i) => make(`file:${f}`, i === 0 && caption ? { caption } : {}));
      const sent = await client.sendMediaGroup(peer, media, thread ? { threadId: thread } : {});
      await refresh();
      return sent.map((m) => seen.get(m.id) ?? view(m));
    },

    /**
     * Forward messages to the bot, as the apps' Forward does. `texts` are
     * posted into the chat by the bot, through the Bot API, to forward from,
     * and taken down again after: Telegram leaves the forward header off the
     * account's own messages, so they wouldn't arrive as forwards. `comment`,
     * if given, goes just ahead of the forwards, the way the apps send what's
     * typed in the forward box. Returns the views of the forwards as they
     * arrived in the bot's chat.
     */
    async forward(texts, { comment, thread } = {}) {
      const token = readFileSync(path.join(SESSION, 'bot-token'), 'utf8').trim();
      const botApi = (method, body) => fetch(`https://api.telegram.org/bot${token}/${method}`, {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
      }).then((r) => r.json());
      const posted = [];
      for (const t of texts) {
        const r = await botApi('sendMessage', { chat_id: USER_ID, text: t, disable_notification: true, ...(thread ? { message_thread_id: thread } : {}) });
        if (!r.ok) throw new Error(`The bot couldn't post a message to forward: ${r.description}`);
        posted.push(r.result.message_id);
      }
      // Each side of a private chat numbers its messages itself: find the account's copies by their text.
      const history = await client.getHistory(peer, { limit: 20 });
      const originals = texts.map((t) => {
        const m = history.find((h) => !h.isOutgoing && h.text === t);
        if (!m) throw new Error(`The message to forward didn't arrive: ${t}`);
        return m.id;
      });
      if (comment) await client.sendText(peer, comment, thread ? { threadId: thread } : {});
      const sent = await client.forwardMessagesById({
        fromChatId: peer, messages: originals, toChatId: peer, ...(thread ? { toThreadId: thread } : {}),
      });
      await botApi('deleteMessages', { chat_id: USER_ID, message_ids: posted }).catch(() => {});
      await refresh();
      return sent.map((m) => seen.get(m.id) ?? view(m));
    },

    /**
     * Open a new thread in the bot's chat, as the "new thread" button in the
     * apps does. Returns its id, for `send(text, { thread })`.
     */
    async createThread(title = 'Test thread') {
      const service = await client.createForumTopic({ chatId: peer, title });
      const id = service.replyToMessage?.threadId ?? service.id;
      log(`⏺ new thread "${title}" → t${id}`);
      return id;
    },

    /** What the bot has said since message `after`, without the lines under the turns. */
    said(after) {
      return api.messages().filter((v) => !v.out && v.id > after && !isStatusLine(v));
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
        if (Date.now() > end) {
          const held = [...guardHeld].some((id) => id > after);
          if (held) throw new EnvironmentError(`Timed out after ${timeout / 1000}s waiting for ${what}, while the memory guard held a message for room`);
          throw new Error(`Timed out after ${timeout / 1000}s waiting for ${what}`);
        }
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
     * on a reply once its turn is over. `thread` limits it to one thread.
     */
    waitForReply({ thread, ...opts } = {}) {
      const done = (v) => buttonList(v).some((b) => /Branch$/.test(b.text));
      return api.waitFor(thread === undefined ? done : (v) => v.thread === thread && done(v),
        { what: `a finished reply (🌱 Branch)${thread === undefined ? '' : ` in t${thread}`}`, ...opts });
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
        await client.getCallbackAnswer({ chatId: peer, message: message.id, data: Buffer.from(button.data), timeout: 15_000 });
      } catch (err) {
        // The bot answers the callback after it has acted, sometimes later than
        // Telegram waits. The press itself still went through.
        if (!/BOT_RESPONSE_TIMEOUT|Timeout|timed out/i.test(err.message)) throw err;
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
      writeFileSync(dest, await client.downloadAsBuffer(message.raw.media));
      return dest;
    },

    async close() {
      await client.destroy().catch(() => {});
    },
  };
  return api;
}

export { buttonList };
