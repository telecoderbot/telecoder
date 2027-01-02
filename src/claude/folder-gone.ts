/**
 * A conversation whose project folder is no longer there: renamed, moved or
 * deleted.
 *
 * It stays where it was, and says so when it's used. Its transcript is filed
 * under that folder, so in another one Claude Code would start an empty
 * conversation, and the home directory, where these used to go, is a place
 * nobody chose for Claude to work in.
 */

import * as fs from 'fs';
import { EntityText, type EntityMessage } from '../telegram/entities.js';

export function folderGoneMessage(folder: string): EntityMessage {
  return new EntityText()
    .add('⚠️ The folder of this conversation is gone: ').code(folder)
    .add('\n\nPut it back to go on here, or start a new conversation in another folder with ').code('/dir').add('.')
    .build();
}

/** Thrown when a claude would have to start in a folder that isn't there. */
export class FolderGoneError extends Error {
  constructor(folder: string) {
    super(`The folder of this conversation is gone: ${folder}. Put it back, or use /dir to start in another one.`);
    this.name = 'FolderGoneError';
  }
}

export function folderIsGone(folder: string): boolean {
  return !fs.existsSync(folder);
}
