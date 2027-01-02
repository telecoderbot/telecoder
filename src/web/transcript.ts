/**
 * A conversation as the web app shows it, read from Claude Code's own log.
 *
 * The log only grows, so after the first read just what was added is read and
 * parsed: a running turn costs its new lines, not the whole file. What an
 * item is follows the readers in session-jsonl.ts: what Claude Code wrote in
 * the user's place is no prompt, and what a /rewind took back is gone.
 */

import * as fs from 'fs';
import {
  extractText,
  isApiErrorRecord,
  isNoReplyRecord,
  isSyntheticUserRecord,
  userTextKind,
  type JsonlRecord,
} from '../claude/session-jsonl.js';
import { messagesInNote } from '../claude/mid-turn-messages.js';
import { narrationText } from '../claude/narration.js';
import { unwrapPaste } from '../telegram/prompt-label.js';
import { CONTEXT_WINDOW } from '../providers/types.js';
import { contextHealthColor, shortenModelName, type ContextHealth } from '../utils/format.js';
import { answersIn, isQuestionTool, type Asked } from './answers.js';
import { escapeHtml, markdownToHtml, plainToHtml } from './markdown-html.js';
import type { Item, ItemKind, ToolCall, Usage } from './protocol.js';

/** Read this much at a time, so a transcript of 100 MB doesn't hold up everything else. */
const CHUNK_BYTES = 2 * 1024 * 1024;
const MAX_TOOL_DETAIL = 200;
const NEWLINE = 10;
// eslint-disable-next-line no-control-regex
const ANSI_STYLE = /\x1b\[[\d;]*m/g;

interface Entry {
  id: string;
  kind: ItemKind;
  at?: number;
  text: string;
  tools?: ToolCall[];
  /** Of something the user sent: the record it follows. Two that follow the same one are a rewind. */
  parent?: string;
  /** Made when it is first asked for. */
  html?: string;
}

const HEALTH: Record<ContextHealth, Usage['health']> = { '🟢': 'fine', '🟡': 'grown', '🟠': 'large', '🔴': 'high' };

/** The input that says most about a tool call, in the order they are looked for. */
const TELLING_INPUTS = ['description', 'file_path', 'notebook_path', 'command', 'pattern', 'query', 'url', 'skill', 'subject', 'prompt', 'path'];

function toolCall(block: { name?: unknown; input?: unknown }): ToolCall {
  const input = (block.input && typeof block.input === 'object' ? block.input : {}) as Record<string, unknown>;
  const key = TELLING_INPUTS.find((name) => typeof input[name] === 'string' && input[name])
    ?? Object.keys(input).find((name) => typeof input[name] === 'string');
  const detail = key ? String(input[key]).replace(/\s+/g, ' ').trim() : '';
  return {
    name: String(block.name ?? 'tool').replace(/^mcp__(.+?)__/, '$1: '),
    detail: detail.length > MAX_TOOL_DETAIL ? `${detail.slice(0, MAX_TOOL_DETAIL)}…` : detail,
  };
}

/** `/compact keep the plan` from Claude Code's record of the command. */
function commandText(text: string): string {
  const name = /<command-name>\s*([^<]*?)\s*<\/command-name>/.exec(text)?.[1];
  if (!name) return text;
  const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(text)?.[1].trim();
  return args ? `${name} ${args}` : name;
}

/** What Claude Code or TeleCoder put around a prompt for Claude to read, and the user never typed. */
function withoutReminders(text: string): string {
  return unwrapPaste(text.replace(/<system-reminder>[\s\S]*?<\/system-reminder>/g, ''));
}

const count = (value: unknown) => (typeof value === 'number' ? value : 0);

export class Transcript {
  private entries: Entry[] = [];
  /** What the last reply ran on, as the footer in Telegram gives it. */
  usage: Usage | undefined;
  /** Questions that have no answer yet, by the id of the call. */
  private asked = new Map<string, Asked>();
  private offset = 0;
  /** The start of a line whose end hasn't been written yet. */
  private rest: Buffer[] = [];
  private inode = 0;
  /** Nothing was there to read the last time. */
  missing = false;
  private reading: Promise<void> | undefined;
  /** Told the number of the first item that is new or changed; everything from there on may be. */
  private readonly listeners = new Set<(from: number) => void>();

  constructor(readonly file: string) {}

  get length(): number {
    return this.entries.length;
  }

  idAt(index: number): string | undefined {
    return this.entries[index]?.id;
  }

  timeAt(index: number): number | undefined {
    return this.entries[index]?.at;
  }

  promptsBefore(index: number): number {
    let prompts = 0;
    for (let i = 0; i < Math.min(index, this.entries.length); i++) if (this.entries[i]!.kind === 'prompt') prompts++;
    return prompts;
  }

  items(from: number, to = this.entries.length): Item[] {
    return this.entries.slice(Math.max(0, from), to).map((entry) => {
      const item: Item = { id: entry.id, kind: entry.kind };
      if (entry.at) item.at = entry.at;
      if (entry.tools) item.tools = entry.tools;
      else item.html = entry.html ??= entry.kind === 'reply' ? markdownToHtml(entry.text) : plainToHtml(entry.text);
      return item;
    });
  }

  get followed(): boolean {
    return this.listeners.size > 0;
  }

  /** Be told of changes. Returns the call that stops that. */
  onChange(listener: (from: number) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  /** Read what was added since the last time. Calls that overlap share one read. */
  refresh(): Promise<void> {
    const { usage } = this;
    this.reading ??= this.read()
      .then((from) => {
        if (from < this.entries.length || this.usage !== usage) for (const listener of this.listeners) listener(from);
      })
      .finally(() => { this.reading = undefined; });
    return this.reading;
  }

  /** Resolves with the first item that is new or changed, which is `length` when none is. */
  private async read(): Promise<number> {
    let handle: fs.promises.FileHandle;
    try {
      handle = await fs.promises.open(this.file, 'r');
    } catch {
      this.missing = true; // not written yet, or cleared out by Claude Code
      return this.entries.length;
    }
    this.missing = false;
    try {
      const { size, ino } = await handle.stat();
      let firstChanged = this.entries.length;
      if (size < this.offset || (this.inode && ino !== this.inode)) {
        this.entries = [];
        this.usage = undefined;
        this.asked.clear();
        this.offset = 0;
        this.rest = [];
        firstChanged = 0;
      }
      this.inode = ino;
      while (this.offset < size) {
        const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, size - this.offset));
        const { bytesRead } = await handle.read(chunk, 0, chunk.length, this.offset);
        if (bytesRead === 0) break;
        this.offset += bytesRead;
        firstChanged = Math.min(firstChanged, this.take(chunk.subarray(0, bytesRead)));
      }
      return firstChanged;
    } finally {
      await handle.close();
    }
  }

  private take(chunk: Buffer): number {
    let firstChanged = this.entries.length;
    let start = 0;
    let newline: number;
    while ((newline = chunk.indexOf(NEWLINE, start)) !== -1) {
      const end = chunk.subarray(start, newline);
      const line = this.rest.length > 0 ? Buffer.concat([...this.rest, end]) : end;
      this.rest = [];
      start = newline + 1;
      firstChanged = Math.min(firstChanged, this.add(line));
    }
    // A copy, or the 2 MB chunk stays in memory for the sake of its last line.
    if (start < chunk.length) this.rest.push(Buffer.from(chunk.subarray(start)));
    return firstChanged;
  }

  /** Take in one line of the log. Returns the first item it changed. */
  private add(line: Buffer): number {
    const before = this.entries.length;
    // Most of a log is what tools gave back and Claude Code's own bookkeeping.
    if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"') && !line.includes('compact_boundary')
      && !line.includes('"hook_additional_context"')) {
      return before;
    }
    let rec: JsonlRecord & { isSidechain?: boolean; attachment?: { type?: unknown; content?: unknown } };
    try {
      rec = JSON.parse(line.toString('utf-8'));
    } catch {
      return before;
    }
    if (!rec || typeof rec !== 'object' || rec.isSidechain) return before;
    const at = rec.timestamp ? Date.parse(rec.timestamp) || undefined : undefined;
    const id = typeof rec.uuid === 'string' ? rec.uuid : `line-${this.offset}-${before}`;

    if (rec.type === 'system' && rec.subtype === 'compact_boundary') {
      const left = (rec as { compactMetadata?: { postTokens?: unknown } }).compactMetadata?.postTokens;
      if (count(left) > 0) this.use(count(left));
      this.entries.push({ id, kind: 'note', at, text: 'Conversation compacted' });
      return before;
    }
    if (rec.type === 'attachment') {
      // Sent while Claude was working, and handed to it with the result of a tool.
      const notes = rec.attachment?.type === 'hook_additional_context' && Array.isArray(rec.attachment.content) ? rec.attachment.content : [];
      const said = notes.map((note) => (typeof note === 'string' ? messagesInNote(note) : undefined)).filter(Boolean).join('\n\n');
      if (said) this.entries.push({ id, kind: 'prompt', at, text: said });
      return before;
    }
    if (rec.type === 'user') return this.addUser(rec, id, at);
    if (rec.type === 'assistant') return this.addAssistant(rec, id, at);
    return before;
  }

  private use(used: number, model = this.usage?.model, effort = this.usage?.effort): void {
    this.usage = {
      used, window: CONTEXT_WINDOW, health: HEALTH[contextHealthColor(used, CONTEXT_WINDOW)], ...(model ? { model } : {}), ...(effort ? { effort } : {}),
    };
  }

  /** The answers to questions of Claude's in what a tool gave back. */
  private addAnswers(rec: JsonlRecord, id: string, at: number | undefined): void {
    if (this.asked.size === 0 || !Array.isArray(rec.message?.content)) return;
    for (const block of rec.message.content as Array<{ type?: unknown; tool_use_id?: unknown; content?: unknown }>) {
      const asked = block?.type === 'tool_result' ? this.asked.get(String(block.tool_use_id)) : undefined;
      if (!asked) continue;
      this.asked.delete(String(block.tool_use_id));
      const answers = answersIn(asked, block.content, (rec as { toolUseResult?: unknown }).toolUseResult);
      if (answers.length === 0) continue;
      const html = answers.map(({ question, answer }) => `<p class="asked">${escapeHtml(question)}</p>${plainToHtml(answer)}`).join('');
      this.entries.push({ id: `${id}-answer`, kind: 'answer', at, text: '', html });
    }
  }

  private addUser(rec: JsonlRecord, id: string, at: number | undefined): number {
    const before = this.entries.length;
    this.addAnswers(rec, id, at);
    if (isSyntheticUserRecord(rec)) return before;
    const content = rec.message?.content;
    const images = Array.isArray(content) ? content.filter((block) => block?.type === 'image').length : 0;
    const said = withoutReminders(extractText(content));
    if (!said && !images) return before;

    const kind = said ? userTextKind(said) : 'prompt';
    if (kind === 'note') {
      const printed = /^<local-command-stdout>([\s\S]*)<\/local-command-stdout>$/.exec(said)?.[1];
      // Of a /compact the log has a note of its own.
      if (printed?.trim() && !/^\W*(?:\[\d+m)?Compacted\b/.test(printed)) {
        this.entries.push({ id, kind: 'said', at, text: printed.replace(ANSI_STYLE, '').trim() });
        return before;
      }
      if (!/^\[Request interrupted/.test(said)) return before;
      this.entries.push({ id, kind: 'note', at, text: 'Interrupted' });
      return before;
    }
    const pictures = images ? `🖼 ${images === 1 ? 'image' : `${images} images`}` : '';
    const text = [kind === 'command' ? commandText(said) : said, pictures].filter(Boolean).join('\n\n');

    const parent = typeof rec.parentUuid === 'string' ? rec.parentUuid : rec.parentUuid === null ? '' : undefined;
    const replaced = parent === undefined ? -1 : this.entries.findIndex((entry) => entry.parent === parent);
    if (replaced !== -1) this.entries.length = replaced;
    this.entries.push({ id, kind, at, text, parent });
    return replaced === -1 ? before : replaced;
  }

  private addAssistant(rec: JsonlRecord, id: string, at: number | undefined): number {
    const before = this.entries.length;
    if (isNoReplyRecord(rec)) return before;
    const content = rec.message?.content;
    if (isApiErrorRecord(rec)) {
      this.entries.push({ id, kind: 'error', at, text: extractText(content) || 'API error' });
      return before;
    }
    const { model, usage } = (rec.message ?? {}) as { model?: unknown; usage?: Record<string, unknown> };
    if (usage) {
      const used = count(usage.input_tokens) + count(usage.cache_read_input_tokens) + count(usage.cache_creation_input_tokens) + count(usage.output_tokens);
      const { effort } = rec as { effort?: unknown };
      this.use(used, typeof model === 'string' ? shortenModelName(model) : undefined, typeof effort === 'string' ? effort : undefined);
    }
    const blocks: unknown[] = Array.isArray(content) ? content : typeof content === 'string' ? [{ type: 'text', text: content }] : [];
    let firstChanged = before;
    blocks.forEach((raw, i) => {
      if (!raw || typeof raw !== 'object') return;
      const block = raw as { type?: unknown; text?: unknown; name?: unknown; input?: unknown; id?: unknown };
      if (block.type === 'tool_use') {
        if (isQuestionTool(block.name)) this.asked.set(String(block.id), { input: block.input });
        const last = this.entries.at(-1);
        if (last?.tools) {
          // A new array: the old one may be on its way to a browser.
          last.tools = [...last.tools, toolCall(block)];
          firstChanged = Math.min(firstChanged, this.entries.length - 1);
        } else {
          this.entries.push({ id: `${id}-${i}`, kind: 'tools', at, text: '', tools: [toolCall(block)] });
        }
        return;
      }
      const text = block.type === 'text' && typeof block.text === 'string' ? block.text.trim() : narrationText(raw);
      if (text) this.entries.push({ id: `${id}-${i}`, kind: 'reply', at, text });
    });
    return firstChanged;
  }
}
