/**
 * The bot's profile picture, kept on disk for the web app (`telecoder web`), where it
 * is the icon of the project the bot is for.
 *
 * Telegram doesn't tell a bot that its picture was changed, so it is asked for every
 * so often. Only one that is new is downloaded.
 */

import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Api } from 'grammy';
import { BOT_ID, config } from '../config.js';
import { downloadFileSecure, getTelegramFileUrl } from '../utils/download.js';
import { detectImageType } from '../utils/file-type.js';
import { getStateDir, readJsonFile, writeJsonFile } from '../utils/json-store.js';
import { sanitizeError } from '../utils/sanitize.js';
import { botPhotoFileName, botPhotoSchema } from './bot-photo-file.js';
import { telegramProxyUrl } from './client-options.js';

const LOOK_AGAIN_MS = 10 * 60_000;

type PhotoApi = Pick<Api, 'getUserProfilePhotos' | 'getFile'>;

export async function noteBotPhoto(api: PhotoApi): Promise<void> {
  const file = path.join(getStateDir(), botPhotoFileName(BOT_ID));
  const { photos } = await api.getUserProfilePhotos(Number(BOT_ID), { limit: 1 });
  // The smallest is 160 pixels wide, four times what the app shows.
  const photo = photos[0]?.reduce((a, b) => (b.width < a.width ? b : a));
  if (!photo) {
    fs.rmSync(file, { force: true });
    return;
  }
  if (readJsonFile(file, botPhotoSchema, 'BotPhoto')?.id === photo.file_unique_id) return;
  const { file_path: at } = await api.getFile(photo.file_id);
  if (!at) throw new Error('Telegram gave no path for the picture');
  const download = path.join(os.tmpdir(), `telecoder_bot_photo_${randomUUID()}.jpg`);
  try {
    await downloadFileSecure(getTelegramFileUrl(config.TELEGRAM_BOT_TOKEN, at), download, { proxyUrl: telegramProxyUrl() });
    const jpeg = fs.readFileSync(download);
    if (detectImageType(jpeg)?.mimeType !== 'image/jpeg') throw new Error('The picture is not a JPEG');
    writeJsonFile(file, { id: photo.file_unique_id, jpeg: jpeg.toString('base64') }, 'BotPhoto');
  } finally {
    fs.rmSync(download, { force: true });
  }
}

/** {@link noteBotPhoto} now and every so often. Call once, at startup. */
export function followBotPhoto(api: PhotoApi): void {
  const look = () => noteBotPhoto(api).catch((err: unknown) => {
    console.debug('[BotPhoto] Could not get the profile picture:', sanitizeError(err));
  });
  void look();
  setInterval(look, LOOK_AGAIN_MS).unref();
}
