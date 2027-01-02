/** A state directory with bots, threads and conversations, as TeleCoder and Claude Code leave them on disk. */

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { sessionJsonlPath } from '../../src/claude/session-jsonl.js';

export const BOT = '700';
export const PROJECT = '/work/mealplan';

let count = 0;
const uuid = () => `00000000-0000-4000-8000-${String(++count).padStart(12, '0')}`;

export const user = (text: string, extra: object = {}) =>
  ({ type: 'user', uuid: uuid(), timestamp: '2026-12-01T10:00:00Z', message: { role: 'user', content: text }, ...extra });
export const reply = (text: string, extra: object = {}) =>
  ({ type: 'assistant', uuid: uuid(), timestamp: '2026-12-01T10:00:05Z', message: { role: 'assistant', content: [{ type: 'text', text }] }, ...extra });
export const tool = (name: string, input: object) =>
  ({ type: 'assistant', uuid: uuid(), message: { role: 'assistant', content: [{ type: 'tool_use', id: 't', name, input }] } });
export const toolResult = (text: string) =>
  ({ type: 'user', uuid: uuid(), message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't', content: text }] } });

export const lines = (records: object[]) => records.map((record) => `${JSON.stringify(record)}\n`).join('');

export interface FixtureThread {
  id: number;
  title: string;
  records: object[];
  minutesAgo?: number;
  deleted?: boolean;
  /** When, for one where that is known. */
  deletedAt?: number;
  /** The thread whose conversation it goes on with, instead of one of its own. */
  conversationOf?: number;
  /** Its directory, instead of PROJECT. */
  project?: string;
}

export interface Fixture {
  dir: string;
  file: (threadId: number) => string;
  append: (threadId: number, ...records: object[]) => void;
  write: (threads: FixtureThread[]) => void;
  remove: () => void;
}

export function makeFixture(threads: FixtureThread[]): Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-web-'));
  const session = (id: number) => `session-${path.basename(dir)}-${id}`;
  const projects = new Map(threads.map((thread) => [thread.id, thread.project ?? PROJECT]));
  const file = (id: number) => sessionJsonlPath(projects.get(id) ?? PROJECT, session(id));
  const write = (all: FixtureThread[]) => {
    const now = Date.now();
    for (const thread of all) projects.set(thread.id, thread.project ?? PROJECT);
    fs.writeFileSync(path.join(dir, `sessions-${BOT}.json`), JSON.stringify({
      sessions: Object.fromEntries(all.map((thread) => [`5:${thread.id}`, [{
        conversationId: `conv-${thread.id}`,
        claudeSessionId: session(thread.conversationOf ?? thread.id),
        projectPath: thread.project ?? PROJECT,
        projectName: path.basename(thread.project ?? PROJECT),
        lastMessagePreview: `prompt of ${thread.title}`,
        createdAt: new Date(now).toISOString(),
        lastActivity: new Date(now - (thread.minutesAgo ?? thread.id) * 60_000).toISOString(),
      }]])),
    }));
    fs.writeFileSync(path.join(dir, `thread-titles-${BOT}.json`), JSON.stringify({
      threads: Object.fromEntries(all.map((thread) => [`5:${thread.id}`, { owner: 'bot', name: `${path.basename(thread.project ?? PROJECT)} · ${thread.title}` }])),
    }));
    fs.writeFileSync(path.join(dir, `deleted-threads-${BOT}.json`), JSON.stringify({
      threads: all.filter((thread) => thread.deleted).map((thread) => `5:${thread.id}`),
      at: Object.fromEntries(all.filter((thread) => thread.deletedAt).map((thread) => [`5:${thread.id}`, thread.deletedAt])),
    }));
  };
  write(threads);
  for (const thread of threads) {
    fs.mkdirSync(path.dirname(file(thread.id)), { recursive: true });
    fs.writeFileSync(file(thread.id), lines(thread.records));
  }
  return {
    dir,
    file,
    write,
    append: (id, ...records) => fs.appendFileSync(file(id), lines(records)),
    remove: () => {
      fs.rmSync(dir, { recursive: true, force: true });
      for (const thread of threads) fs.rmSync(file(thread.id), { force: true });
    },
  };
}
