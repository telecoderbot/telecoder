import * as fs from 'fs';
import * as path from 'path';
import { z } from 'zod';
import { ensureStateDir, getStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';
import { parseSessionKey } from '../utils/session-key.js';

const favoriteSchema = z.object({
  path: z.string(),
  addedAt: z.string(),
});

const favoritesDataSchema = z.object({
  sessions: z.record(z.string(), z.array(favoriteSchema)),
});

export type Favorite = z.infer<typeof favoriteSchema>;

const FAVORITES_DIR = getStateDir();
const FAVORITES_FILE = path.join(FAVORITES_DIR, 'project-favorites.json');

/** The chat a session key belongs to: every thread of a chat shares one list. */
function chatKeyOf(sessionKey: string): string {
  return String(parseSessionKey(sessionKey).chatId);
}

/**
 * Lists saved per thread, before the list was per chat, folded into their
 * chat's: the chat's own first, then each thread's in turn, no path twice.
 */
function foldThreadLists(sessions: Record<string, Favorite[]>): { data: Record<string, Favorite[]>; folded: boolean } {
  const data: Record<string, Favorite[]> = {};
  let folded = false;
  const keys = Object.keys(sessions).sort((a, b) => Number(a.includes(':')) - Number(b.includes(':')));
  for (const key of keys) {
    const chatKey = chatKeyOf(key);
    if (chatKey !== key) folded = true;
    const list = (data[chatKey] ??= []);
    for (const fav of sessions[key]) {
      if (!list.some((f) => f.path === fav.path)) list.push(fav);
    }
  }
  return { data, folded };
}

/**
 * One list per chat, shared by every thread in it and by every bot: the same
 * person moves their bots across the same projects. Each bot is its own process, so the file is the only copy
 * that counts, and it's read before every use. A bot saving from what it loaded
 * earlier would put back whatever the others had changed since.
 *
 * Saves aren't locked against each other. They only happen on a button tap, so
 * two landing in the same instant isn't worth guarding, and at worst loses a tap.
 */
class ProjectFavoritesManager {
  private data: Record<string, Favorite[]> = {};

  constructor() {
    ensureStateDir(FAVORITES_DIR, 'ProjectFavorites');
  }

  private refresh(): void {
    if (!fs.existsSync(FAVORITES_FILE)) {
      this.data = {};
      return;
    }
    // A file that's there but can't be read isn't an empty one: keep what we last
    // read, or the next save would wipe every chat's favorites.
    const loaded = readJsonFile(FAVORITES_FILE, favoritesDataSchema, 'ProjectFavorites');
    if (!loaded) return;
    const { data, folded } = foldThreadLists(loaded.sessions);
    this.data = data;
    if (folded) this.save();
  }

  private save(): void {
    writeJsonFile(FAVORITES_FILE, { sessions: this.data }, 'ProjectFavorites');
  }

  list(sessionKey: string): Favorite[] {
    this.refresh();
    return this.data[chatKeyOf(sessionKey)] ?? [];
  }

  has(sessionKey: string, projectPath: string): boolean {
    const normalized = path.resolve(projectPath);
    return this.list(sessionKey).some((f) => f.path === normalized);
  }

  add(sessionKey: string, projectPath: string): boolean {
    this.refresh();
    const normalized = path.resolve(projectPath);
    const chatKey = chatKeyOf(sessionKey);
    const existing = this.data[chatKey] ?? [];
    if (existing.some((f) => f.path === normalized)) return false;
    existing.push({ path: normalized, addedAt: new Date().toISOString() });
    this.data[chatKey] = existing;
    this.save();
    return true;
  }

  remove(sessionKey: string, projectPath: string): boolean {
    this.refresh();
    const normalized = path.resolve(projectPath);
    const chatKey = chatKeyOf(sessionKey);
    const existing = this.data[chatKey] ?? [];
    const filtered = existing.filter((f) => f.path !== normalized);
    if (filtered.length === existing.length) return false;
    this.data[chatKey] = filtered;
    this.save();
    return true;
  }
}

export const projectFavorites = new ProjectFavoritesManager();
