/**
 * Pending-branch storage. When a user branches a conversation from Bot A to Bot B,
 * Bot A writes the truncated transcript here keyed by Bot B's id. Bot B picks
 * it up on the next user message and offers accept/decline.
 *
 * File: ~/.telecoder/pending-branches-<targetBotId>.json
 * Structure: { users: { [userId]: PendingBranch } } — keyed by the Telegram
 * user id, not the chatId, because each bot has its own private DM with the
 * user (different chatId per bot). Routing by user id lets a branch from a
 * DM with Bot A land in the DM with Bot B without either side knowing the
 * other's chatId. The target bot's chat resolves when the user actually
 * messages it — wherever they message from, that's where the offer shows up.
 *
 * Cross-bot handoff is via the shared `~/.telecoder/` dir on disk — every
 * worker on this machine can read/write any bot's file. The target worker
 * doesn't get a live notification; it polls on each incoming user message.
 */

import * as path from 'path';
import type { MessageEntity } from 'grammy/types';
import { z } from 'zod';
import { ensureStateDir, getStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';

const HISTORY_DIR = getStateDir();

const promptSchema = z.object({
  text: z.string(),
  entities: z.custom<MessageEntity[]>((value) => Array.isArray(value)),
});

/** What /branch <prompt> has the branch start on, as Telegram had it. */
export type BranchPrompt = z.infer<typeof promptSchema>;

const pendingBranchSchema = z.object({
  fromBotName: z.string(),
  fromBotId: z.string(),
  /** Source chat the branch was created in — informational, not used for routing. */
  fromChatId: z.number().optional(),
  projectPath: z.string(),
  // The truncated JSONL content, inline. JSONL is small (<1 MB even for very
  // long conversations) so inlining is cheaper than a separate file with its
  // own lifecycle.
  jsonl: z.string(),
  topic: z.string().optional(),
  assistantPreview: z.string().optional(),
  /** What it starts on once it's accepted. */
  prompt: promptSchema.optional(),
  createdAt: z.string(),
  /** Set to true once the target bot has proactively notified the user. The
   * lazy in-message path still works regardless; this flag just prevents
   * the proactive watcher from spamming on every file change / restart. */
  offered: z.boolean().optional(),
});

const fileSchema = z.object({
  users: z.record(z.string(), pendingBranchSchema),
});

export type PendingBranch = z.infer<typeof pendingBranchSchema>;

function pathFor(botId: string): string {
  return path.join(HISTORY_DIR, `pending-branches-${botId}.json`);
}

function loadFile(botId: string): { users: Record<string, PendingBranch> } {
  return readJsonFile(pathFor(botId), fileSchema, 'PendingBranches') ?? { users: {} };
}

// rethrow: callers confirm "Branched." to the user immediately after writing, so
// a swallowed failure would report a handoff that never landed on disk.
function saveFile(botId: string, data: { users: Record<string, PendingBranch> }): void {
  ensureStateDir(HISTORY_DIR, 'PendingBranches');
  writeJsonFile(pathFor(botId), data, 'PendingBranches', { rethrow: true });
}

/** Write a pending branch to the target bot's file, replacing any existing one for this user. */
export function putPendingBranch(targetBotId: string, userId: number, branch: PendingBranch): void {
  const data = loadFile(targetBotId);
  data.users[String(userId)] = branch;
  saveFile(targetBotId, data);
}

/** Read the pending branch for this (target bot, user), if any. */
export function getPendingBranch(targetBotId: string, userId: number): PendingBranch | undefined {
  const data = loadFile(targetBotId);
  return data.users[String(userId)];
}

/** Remove the pending branch for this (target bot, user). No-op if missing. */
export function removePendingBranch(targetBotId: string, userId: number): void {
  const data = loadFile(targetBotId);
  if (!(String(userId) in data.users)) return;
  delete data.users[String(userId)];
  saveFile(targetBotId, data);
}

/** Flag a branch as already-offered so the proactive watcher won't re-send it. */
export function markBranchOffered(targetBotId: string, userId: number): void {
  const data = loadFile(targetBotId);
  const entry = data.users[String(userId)];
  if (!entry) return;
  if (entry.offered) return;
  data.users[String(userId)] = { ...entry, offered: true };
  saveFile(targetBotId, data);
}

/** Return all pending branches for a bot, keyed by userId (string). */
export function listPendingBranches(targetBotId: string): Record<string, PendingBranch> {
  return loadFile(targetBotId).users;
}

/** Path that contains pending branches for this bot — useful for file watching. */
export function pendingBranchesPathFor(targetBotId: string): string {
  return pathFor(targetBotId);
}
