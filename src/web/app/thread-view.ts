/**
 * The open thread.
 *
 * A thread stays in the page after you leave it, hidden, so going back to it
 * is showing it again as it was. The browser itself skips drawing whatever is
 * out of view (`content-visibility` in app.css), which keeps a long thread as
 * quick as a short one and lets Ctrl+F still find text in it. What it skips
 * has a guessed height until it comes near, and its scroll anchoring keeps
 * what you read in place when a guess turns out wrong.
 */

import type { Item, ItemButton, ItemFile } from '../protocol.js';
import { promptsIn, type Conversation } from './conversation.js';
import { clock, el, fileSize, setText } from './dom.js';
import { rangeOf } from './find-words.js';
import { describePending, type PendingMessage } from './pending.js';

/** Items drawn when a thread opens, and how many more each time you near the top. */
const FIRST_ITEMS = 60;
const MORE_ITEMS = 100;
const KEPT_PANES = 15;
const NEAR_TOP_PX = 1500;
/** A prompt this near the top is the one you are at. */
const PROMPT_AT_TOP_PX = 60;
/** This close to the end counts as at the end, where the thread is followed as it grows. */
const AT_END_PX = 40;

interface Pane {
  key: string;
  conversation: Conversation;
  scroller: HTMLElement;
  content: HTMLElement;
  /** Below the conversation: what you sent that isn't in it yet, and whether Claude is working. */
  tail: HTMLElement;
  /** The number of the first item that has an element. */
  first: number;
  scrollTop: number;
  /** Whether the end is followed as the thread grows. Only you scrolling up stops that. */
  atEnd: boolean;
  /** Something was added below what you are reading. */
  unseen: boolean;
  /** Getting older items from the server. */
  loading?: boolean;
}

function toolsElement(item: Item, open: boolean): HTMLElement {
  const calls = item.tools ?? [];
  const last = calls.at(-1);
  const details = el('details', 'tools') as HTMLDetailsElement;
  details.open = open;
  const summary = el('summary', '', el('span', 'count', calls.length === 1 ? '1 tool call' : `${calls.length} tool calls`));
  if (last) summary.append(el('span', 'last', `${last.name} ${last.detail}`));
  details.append(summary, el('ol', '', ...calls.map((call) => el('li', '', el('b', '', call.name), ' ', call.detail))));
  return details;
}

function buttonElement({ text, data, url }: ItemButton, message: number | undefined): HTMLElement {
  if (url !== undefined) {
    const link = el('a', 'button', text) as HTMLAnchorElement;
    if (/^(?:https?|tg):/.test(url)) link.href = url;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    return link;
  }
  const made = el('button', '', text) as HTMLButtonElement;
  made.type = 'button';
  made.dataset.press = data;
  made.dataset.message = String(message);
  return made;
}

function fileElement({ name, size, url, picture }: ItemFile): HTMLElement {
  if (!url) return el('div', 'sent-file', el('span', 'name', name), el('span', 'about', 'There is no copy of this file here'));
  const link = (to: string, ...content: Array<Node | string>) => {
    const made = el('a', '', ...content) as HTMLAnchorElement;
    made.href = to;
    return made;
  };
  const opens = (made: HTMLAnchorElement) => Object.assign(made, { target: '_blank', rel: 'noopener noreferrer' });
  const open = opens(link(url, name));
  open.className = 'name';
  const download = link(`${url}?download`, 'Download');
  download.download = name;
  const made = el('div', 'sent-file', open, ...(size === undefined ? [] : [el('span', 'about', fileSize(size))]), download);
  if (picture) {
    const image = Object.assign(el('img') as HTMLImageElement, { src: url, alt: name, loading: 'lazy' });
    const shown = opens(link(url, image));
    shown.className = 'picture';
    // Not one after all, or its copy is gone by now.
    image.addEventListener('error', () => shown.remove());
    made.prepend(shown);
  }
  return made;
}

function itemElement(item: Item, toolsOpen: boolean): HTMLElement {
  const element = el('article', `item ${item.kind}`);
  if (item.kind === 'tools') element.append(toolsElement(item, toolsOpen));
  // Escaped by the server (markdown-html.ts), and the page's policy runs no script in it.
  else element.innerHTML = item.html ?? '';
  if (item.file) element.prepend(fileElement(item.file));
  if (item.rows) element.append(...item.rows.map((row) => el('div', 'answers', ...row.map((button) => buttonElement(button, item.message)))));
  if (item.at && (item.kind === 'prompt' || item.kind === 'command')) {
    element.dataset.at = String(item.at);
    showTime(element);
  }
  return element;
}

/** Drawn by app.css from the attribute, so it's not in what you copy or search for. */
function showTime(element: HTMLElement): void {
  element.dataset.time = clock(Number(element.dataset.at));
}

function pendingElement(message: PendingMessage): HTMLElement {
  const button = (action: string, label: string) => {
    const made = el('button', '', label) as HTMLButtonElement;
    made.type = 'button';
    made.dataset.pending = action;
    made.dataset.id = message.id;
    return made;
  };
  const done = message.state === 'over' || (message.state === 'sent' && (message.as === 'command' || message.as === 'answer'));
  const buttons = message.state === 'failed' ? [button('again', 'Try again'), button('edit', 'Edit')] : done ? [button('dismiss', 'Dismiss')] : [];
  return el('article', `item prompt pending ${message.state}`,
    el('div', 'plain', message.text), el('p', 'how', describePending(message), ...buttons));
}

/** Whether two versions of an item are drawn the same. */
function same(a: Item | undefined, b: Item | undefined): boolean {
  return a === b || (!!a && !!b && a.id === b.id && a.html === b.html && a.tools?.length === b.tools?.length
    && JSON.stringify([a.rows, a.file]) === JSON.stringify([b.rows, b.file]));
}

/** Where the last reply says `words`. */
function findQuote(content: HTMLElement, words: string): { item: HTMLElement; range: Range } | undefined {
  for (let item = content.lastElementChild as HTMLElement | null; item && !item.matches('.prompt'); item = item.previousElementSibling as HTMLElement | null) {
    const range = item.matches('.reply') ? rangeOf(item, words) : undefined;
    if (range) return { item, range };
  }
  return undefined;
}

/** Whether a prompt starts above the top of the screen. */
function isAbove(prompt: Element, top: number): boolean {
  return prompt.getBoundingClientRect().top < top - 4;
}

export class ThreadView {
  /** The one used longest ago first. */
  private readonly panes = new Map<string, Pane>();
  private current: Pane | undefined;
  private toolsOpen = false;
  private day = new Date().toDateString();
  /** What the highlighted words were last looked up for. */
  private marked: { pane?: Pane; conversation?: Conversation; quote?: string; asks?: boolean } = {};
  /** The reply with the highlighted words, and where they are. */
  private mark: { item: HTMLElement; range: Range } | undefined;
  private readonly loading = el('p', 'empty', 'Loading…');
  /** Heights change as items come into view, and with the window: the end stays in view then. */
  private readonly resized = new ResizeObserver(() => {
    this.placeLine();
    this.follow();
    this.showJumps();
  });

  constructor(
    private readonly host: HTMLElement,
    private readonly source: {
      conversation: (key: string) => Conversation | undefined;
      older: (key: string, limit: number) => Promise<void>;
      pending: (key: string) => PendingMessage[];
      isWorking: (key: string) => boolean;
      /** The words of the last reply that ask you something, or else tell what is left for you to do. */
      toActOn: (key: string) => { quote: string; asks: boolean } | undefined;
      /** Press a button of something the bot said. Resolves with what it says to that, if anything. */
      press: (key: string, message: number, data: string) => Promise<string | undefined>;
    },
    /** The first two show whenever there is a prompt above, the last two while you are further up. */
    private readonly jumps: { start: HTMLElement; previous: HTMLElement; next: HTMLElement; end: HTMLElement; position: HTMLElement },
  ) {
    host.addEventListener('click', (event) => {
      const button = (event.target as Element).closest<HTMLButtonElement>('button[data-press]');
      if (button && this.current) void this.press(this.current.key, button);
    });
  }

  /** What the button does shows by itself, when the bot changes what it said. */
  private async press(key: string, button: HTMLButtonElement): Promise<void> {
    const item = button.closest('.item')!;
    const buttons = [...item.querySelectorAll<HTMLButtonElement>('button[data-press]')];
    for (const one of buttons) one.disabled = true;
    button.classList.add('pressed');
    item.querySelector('.told')?.remove();
    let told: string | undefined;
    try {
      told = await this.source.press(key, Number(button.dataset.message), button.dataset.press!);
    } catch (err) {
      told = err instanceof Error && err.message ? err.message : 'That didn\'t get there. Try again.';
    }
    for (const one of buttons) one.disabled = false;
    button.classList.remove('pressed');
    if (told) item.append(el('p', 'told', told));
    this.follow();
  }

  /** Put a thread on the screen, from what is here already. */
  show(key: string): void {
    const conversation = this.source.conversation(key);
    const pane = conversation && this.paneFor(key, conversation);
    if (this.current && this.current !== pane) {
      this.current.scroller.classList.add('away');
      this.resized.disconnect();
    }
    this.current = pane;
    this.markQuote();
    if (!pane) {
      this.showJumps();
      this.host.append(this.loading);
      return;
    }
    this.drawTail(pane);
    this.loading.remove();
    pane.scroller.classList.remove('away');
    if (pane.atEnd) this.follow();
    else if (pane.scroller.scrollTop !== pane.scrollTop) pane.scroller.scrollTop = pane.scrollTop;
    this.showJumps();
    this.resized.observe(pane.content);
    this.resized.observe(pane.tail);
    this.resized.observe(pane.scroller);
  }

  private paneFor(key: string, conversation: Conversation): Pane {
    let pane = this.panes.get(key);
    if (!pane || !this.patch(pane, conversation)) {
      pane?.scroller.remove();
      pane = this.build(key, conversation);
      this.host.append(pane.scroller);
    }
    this.panes.delete(key);
    this.panes.set(key, pane);
    for (const [oldest, { scroller }] of this.panes) {
      if (this.panes.size <= KEPT_PANES) break;
      scroller.remove();
      this.panes.delete(oldest);
    }
    return pane;
  }

  private build(key: string, conversation: Conversation): Pane {
    const content = el('div', 'content');
    const tail = el('div', 'tail');
    const scroller = el('div', 'scroller', content, tail);
    const first = Math.max(conversation.from, conversation.from + conversation.items.length - FIRST_ITEMS);
    const pane: Pane = { key, conversation, scroller, content, tail, first, scrollTop: 0, atEnd: true, unseen: false };
    content.append(...this.elements(conversation, first));
    if (conversation.missing) {
      // Above what the bot said itself, which would otherwise look like all there ever was.
      scroller.prepend(el('p', 'empty', 'This conversation is no longer on the server: Claude Code clears out logs it hasn\'t used for a while.'));
    } else if (conversation.items.length === 0) {
      content.append(el('p', 'empty', 'Nothing has been said here yet.'));
    }
    scroller.addEventListener('scroll', () => {
      if (this.current !== pane) return;
      const up = scroller.scrollTop < pane.scrollTop - 1;
      pane.scrollTop = scroller.scrollTop;
      if (scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop < AT_END_PX) pane.atEnd = true;
      // Being away from the end without having gone up is the thread growing, which follow() sees to.
      else if (up) pane.atEnd = false;
      this.showJumps();
      if (scroller.scrollTop < NEAR_TOP_PX) void this.more(pane, MORE_ITEMS);
    }, { passive: true });
    return pane;
  }

  private elements(conversation: Conversation, from: number, to = conversation.from + conversation.items.length): HTMLElement[] {
    return conversation.items.slice(from - conversation.from, to - conversation.from).map((item) => itemElement(item, this.toolsOpen));
  }

  private showJumps(): void {
    const pane = this.current;
    if (pane?.atEnd) pane.unseen = false;
    const { start, previous, next, end, position } = this.jumps;
    start.hidden = previous.hidden = !pane || !this.hasPromptAbove(pane);
    next.hidden = end.hidden = !pane || pane.atEnd;
    end.classList.toggle('unseen', pane?.unseen === true);
    const at = pane && this.position(pane);
    position.hidden = !at;
    if (!at) return;
    setText(position, `${at.prompt} / ${at.of}`);
    position.title = `Prompt ${at.prompt} of the ${at.of} you sent`;
  }

  /** The prompt you are reading the answer to, and how many there are. Nothing for a thread with fewer than two. */
  private position({ atEnd, content, conversation, scroller }: Pane): { prompt: number; of: number } | undefined {
    if (conversation.promptsBefore === undefined) return undefined;
    const of = conversation.promptsBefore + promptsIn(conversation.items);
    if (of < 2) return undefined;
    if (atEnd) return { prompt: of, of };
    const prompts = content.querySelectorAll('.item.prompt');
    const top = scroller.getBoundingClientRect().top;
    // They are in order, and looking at all of them takes long in a thread with hundreds.
    let [reached, below] = [0, prompts.length];
    while (reached < below) {
      const middle = (reached + below) >> 1;
      if (prompts[middle]!.getBoundingClientRect().top > top + PROMPT_AT_TOP_PX) below = middle;
      else reached = middle + 1;
    }
    return { prompt: Math.max(1, of - (prompts.length - reached)), of };
  }

  private hasPromptAbove({ first, content, scroller }: Pane): boolean {
    // What isn't drawn yet has one, as a conversation starts with a prompt.
    if (first > 0) return true;
    const prompt = content.querySelector('.item.prompt');
    return !!prompt && isAbove(prompt, scroller.getBoundingClientRect().top);
  }

  /** After midnight, what you sent today is from yesterday. */
  updateTimes(): void {
    const day = new Date().toDateString();
    if (day === this.day) return;
    this.day = day;
    for (const element of this.host.querySelectorAll<HTMLElement>('.item[data-at]')) showTime(element);
  }

  /** What is below the conversation changed. */
  updateTail(key: string): void {
    if (this.current?.key !== key) return;
    this.markQuote();
    this.drawTail(this.current);
  }

  /** Highlight what to act on, with a line beside it. Both are drawn by app.css, and the text itself stays as it is. */
  private markQuote(): void {
    // A browser without highlights shows the text without.
    if (!('highlights' in CSS)) return;
    const pane = this.current;
    const conversation = pane?.conversation;
    const { quote, asks } = (pane && this.source.toActOn(pane.key)) ?? {};
    const { marked } = this;
    if (marked.pane === pane && marked.conversation === conversation && marked.quote === quote && marked.asks === asks) return;
    this.marked = { pane, conversation, quote, asks };
    CSS.highlights.delete('asked');
    CSS.highlights.delete('to-do');
    delete this.mark?.item.dataset.marked;
    this.mark = pane && quote ? findQuote(pane.content, quote) : undefined;
    if (!this.mark) return;
    const name = asks ? 'asked' : 'to-do';
    CSS.highlights.set(name, new Highlight(this.mark.range));
    this.mark.item.dataset.marked = name;
    this.placeLine();
  }

  /** Put the line beside the highlighted words, which move when the text wraps differently. */
  private placeLine(): void {
    if (!this.mark) return;
    const { item, range } = this.mark;
    const words = range.getBoundingClientRect();
    item.style.setProperty('--line-top', `${words.top - item.getBoundingClientRect().top}px`);
    item.style.setProperty('--line-height', `${words.height}px`);
  }

  private drawTail({ key, tail }: Pane): void {
    const pending = this.source.pending(key);
    const working = this.source.isWorking(key);
    const now = JSON.stringify([pending, working]);
    if (tail.dataset.shows === now) return;
    tail.dataset.shows = now;
    const dots = el('p', 'dots', el('i'), el('i'), el('i'));
    dots.setAttribute('aria-label', 'Claude is working');
    tail.replaceChildren(...pending.map(pendingElement), ...(working ? [dots] : []));
    this.follow();
  }

  private follow(): void {
    if (this.current?.atEnd) this.current.scroller.scrollTop = this.current.scroller.scrollHeight;
  }

  /** Items of a thread changed. */
  update(key: string): void {
    if (this.current?.key === key || !this.current) this.show(key);
  }

  /** Bring what is drawn in line with the conversation, touching only what differs. False if it has to be drawn anew. */
  private patch(pane: Pane, conversation: Conversation): boolean {
    const old = pane.conversation;
    if (old === conversation) return true;
    if (old.id !== conversation.id || conversation.from > pane.first || old.items.length === 0 || old.missing !== conversation.missing) return false;
    const end = conversation.from + conversation.items.length;
    let from = pane.first;
    while (from < end && same(old.items[from - old.from], conversation.items[from - conversation.from])) from++;
    pane.conversation = conversation;
    const elements = this.elements(conversation, from);
    const outdated = [...pane.content.children].slice(from - pane.first);
    // What you opened to look at stays open while calls are added to it.
    const [was, now] = [outdated[0]?.firstElementChild, elements[0]?.firstElementChild];
    if (was instanceof HTMLDetailsElement && now instanceof HTMLDetailsElement) now.open = was.open;
    for (const element of outdated) element.remove();
    pane.content.append(...elements);
    if (elements.length > 0 && !pane.atEnd) pane.unseen = true;
    return true;
  }

  /** Draw items above the ones that are there, and get them first if need be. */
  private async more(pane: Pane, count: number): Promise<void> {
    if (pane.loading) return;
    if (pane.first === pane.conversation.from && pane.first > 0) {
      pane.loading = true;
      try {
        await this.source.older(pane.key, count);
      } catch (err) {
        console.warn('Could not get older messages:', err);
        return;
      } finally {
        pane.loading = false;
      }
      const conversation = this.source.conversation(pane.key);
      if (!conversation || conversation.id !== pane.conversation.id) return;
      pane.conversation = conversation;
    }
    const first = Math.max(pane.conversation.from, pane.first - count);
    if (first === pane.first) return;
    // By hand: at the very top the browser leaves the scroll position alone.
    const { scroller, content } = pane;
    const anchor = content.firstElementChild!;
    const top = anchor.getBoundingClientRect().top;
    scroller.style.overflowAnchor = 'none';
    content.prepend(...this.elements(pane.conversation, first, pane.first));
    scroller.scrollTop += anchor.getBoundingClientRect().top - top;
    scroller.style.overflowAnchor = '';
    pane.first = first;
  }

  scroll(by: 'line' | 'page', direction: 1 | -1): void {
    const scroller = this.current?.scroller;
    scroller?.scrollBy({ top: direction * (by === 'line' ? 80 : scroller.clientHeight * 0.9) });
  }

  toEnd(): void {
    if (!this.current) return;
    this.current.atEnd = true;
    this.follow();
    this.showJumps();
  }

  async toStart(): Promise<void> {
    const pane = this.current;
    if (!pane) return;
    await this.more(pane, pane.first);
    // What came in from the server may have left a part undrawn.
    await this.more(pane, pane.first);
    if (this.current === pane) pane.scroller.scrollTop = 0;
    this.showJumps();
  }

  /** Go to the prompt before or after the top of the screen. */
  async toPrompt(direction: 1 | -1): Promise<void> {
    const pane = this.current;
    if (!pane) return;
    const top = pane.scroller.getBoundingClientRect().top;
    const find = () => {
      const prompts = [...pane.content.querySelectorAll('.item.prompt')];
      return direction === 1
        ? prompts.find((prompt) => prompt.getBoundingClientRect().top > top + PROMPT_AT_TOP_PX)
        : prompts.reverse().find((prompt) => isAbove(prompt, top));
    };
    let found = find();
    while (!found && direction === -1 && pane.first > 0 && this.current === pane) {
      const { first } = pane;
      await this.more(pane, MORE_ITEMS);
      if (pane.first === first) break;
      found = find();
    }
    if (found) found.scrollIntoView({ block: 'start' });
    else if (direction === 1) this.toEnd();
    this.showJumps();
  }

  toggleTools(): void {
    this.toolsOpen = !this.toolsOpen;
    for (const pane of this.panes.values()) {
      for (const details of pane.content.querySelectorAll<HTMLDetailsElement>('details.tools')) details.open = this.toolsOpen;
    }
  }
}
