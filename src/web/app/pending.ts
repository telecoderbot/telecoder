/**
 * What you sent and the conversation doesn't have yet.
 *
 * A message shows the moment you send it. Claude Code's log has it once Claude
 * does, which is later when a turn is running, and then the one from the log
 * takes its place. Some never get there: a command of the bot's, the answer to
 * a question, one you took back in Telegram.
 */

import type { Item, SendAnswer } from '../protocol.js';
import type { Conversation } from './conversation.js';

export interface PendingMessage {
  id: string;
  key: string;
  text: string;
  /** `delayed`: the bot isn't there, and it keeps trying. `over`: the bot is done with it, and the conversation doesn't have it. */
  state: 'sending' | 'delayed' | 'sent' | 'over' | 'failed';
  as?: SendAnswer['as'];
  /** Claude was working when it was sent. */
  waits: boolean;
  /** Why it failed. */
  problem?: string;
  /** Where the conversation ended when it was sent. What is before that isn't this message. */
  conversation?: string;
  after: number;
}

/** The log can be a moment behind the bot. */
const LOG_BEHIND_MS = 3000;

const inOneLine = (text: string) => text.replace(/\s+/g, ' ').trim();

/** The text of an item, whose HTML the server made. */
function textOf(html: string): string {
  const template = document.createElement('template');
  template.innerHTML = html;
  return template.content.textContent ?? '';
}

export class Pending {
  private messages: PendingMessage[] = [];
  /** By item that turned out to be one of these: what of its text wasn't. */
  private readonly left = new Map<string, string>();

  constructor(private readonly changed: (key: string) => void, private readonly read = textOf) {}

  of(key: string): PendingMessage[] {
    return this.messages.filter((message) => message.key === key);
  }

  /** The threads that have any. */
  keys(): string[] {
    return [...new Set(this.messages.map((message) => message.key))];
  }

  add(key: string, text: string, conversation: Conversation | undefined, waits: boolean): string {
    const id = crypto.randomUUID();
    // The bot is done with these, and you have moved on.
    this.messages = this.messages.filter((message) => message.key !== key || message.state !== 'over');
    this.messages.push({
      id, key, text, waits, state: 'sending', conversation: conversation?.id,
      after: conversation ? conversation.from + conversation.items.length : 0,
    });
    this.changed(key);
    return id;
  }

  /** The conversation has more in it: whatever of these is in there now is no longer pending. */
  arrived(key: string, conversation: Conversation): void {
    const waiting = this.of(key);
    for (const message of waiting) {
      // In another conversation than it was sent in, as after /clear, all of it is new.
      const from = message.conversation === conversation.id ? message.after : 0;
      if (conversation.items.some((item, i) => conversation.from + i >= from && this.takeFrom(item, message.text))) this.drop(message.id);
    }
    if (this.of(key).length < waiting.length) this.changed(key);
  }

  /** Whether an item has this text in it. It counts once, so the next message with the same words is another. */
  private takeFrom({ id, kind, html }: Item, text: string): boolean {
    if (kind !== 'prompt' && kind !== 'command' && kind !== 'answer') return false;
    const wanted = inOneLine(text);
    // Messages that Claude got in one go are one item.
    const left = this.left.get(id) ?? inOneLine(this.read(html ?? ''));
    const at = ` ${left} `.indexOf(` ${wanted} `);
    if (at === -1) return false;
    this.left.set(id, inOneLine(`${left.slice(0, at)} ${left.slice(at + wanted.length)}`));
    return true;
  }

  /** Whether something is still on its way to the bot, and would be lost with the page. */
  get sending(): boolean {
    return this.messages.some(({ state }) => state === 'sending' || state === 'delayed' || state === 'failed');
  }

  sent(id: string, as: SendAnswer['as']): void {
    this.update(id, { state: 'sent', as, problem: undefined });
  }

  delayed(id: string): void {
    this.update(id, { state: 'delayed' });
  }

  failed(id: string, problem: string): void {
    this.update(id, { state: 'failed', problem });
  }

  handled(id: string): void {
    setTimeout(() => this.update(id, { state: 'over' }), LOG_BEHIND_MS);
  }

  retry(id: string): PendingMessage | undefined {
    this.update(id, { state: 'sending', problem: undefined });
    return this.messages.find((message) => message.id === id);
  }

  /** The thread it starts is there now, and goes by this key. */
  move(id: string, key: string): void {
    const message = this.messages.find((one) => one.id === id);
    if (!message) return;
    const from = message.key;
    this.update(id, { key });
    this.changed(from);
  }

  /** Take one away. Returns it, to put its text back in the box. */
  drop(id: string): PendingMessage | undefined {
    const message = this.messages.find((one) => one.id === id);
    this.messages = this.messages.filter((one) => one !== message);
    return message;
  }

  private update(id: string, change: Partial<PendingMessage>): void {
    const at = this.messages.findIndex((message) => message.id === id);
    if (at === -1) return;
    this.messages[at] = { ...this.messages[at]!, ...change };
    this.changed(this.messages[at]!.key);
  }
}

/** What to say under a message about how it is going. */
export function describePending({ state, as, waits, problem }: PendingMessage): string {
  if (state === 'sending') return 'Sending…';
  if (state === 'delayed') return 'The bot is away. It goes as soon as that is back.';
  if (state === 'failed') return `Not sent. ${problem ?? ''}`.trim();
  if (as === 'command') return 'The bot has it';
  if (as === 'answer') return 'Your answer to the question';
  if (state === 'over') return 'Not in this conversation';
  return waits ? 'Claude gets it at its next step' : 'Sent';
}
