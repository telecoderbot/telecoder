import { Context } from 'grammy';
import * as fs from 'fs';
import * as path from 'path';
import { config } from '../../config.js';
import { sendToAgent } from '../../providers/provider-router.js';
import { sessionManager } from '../../claude/session-manager.js';
import { messageSender } from '../../telegram/message-sender.js';
import { closeTurn, relayCatchUpIfMissed } from './message/turn-notify.js';
import { isDuplicate, markProcessed } from '../../telegram/deduplication.js';
import { isStaleMessage } from '../middleware/stale-filter.js';
import { runQueuedTurn } from './message/shared.js';
import { guardTurn } from './message/turn-runner.js';
import type { Resendable } from './resend.js';
import { downloadFileSecure, getTelegramFileUrl } from '../../utils/download.js';
import { telegramProxyUrl } from '../../telegram/client-options.js';
import { sanitizeError } from '../../utils/sanitize.js';
import { isValidImageFile, getFileType } from '../../utils/file-type.js';
import { type Document, type PhotoSize } from 'grammy/types';
import type { ImageAttachment } from '../../providers/types.js';
import { getSessionKeyFromCtx } from '../../utils/session-key.js';
import { requireSession } from './session-guard.js';
import { progressCallbacks, withStreamingTurn } from '../../telegram/streaming-turn.js';
import { ensureUploadsDir } from '../../utils/uploads-dir.js';

function sanitizeFileName(name: string): string {
  return path.basename(name).replace(/[^a-zA-Z0-9._-]/g, '_');
}

export function pickLargestPhoto(photoSizes: PhotoSize[]): PhotoSize {
  return photoSizes.reduce((best, current) => {
    const bestSize = best.file_size || 0;
    const currentSize = current.file_size || 0;
    return currentSize > bestSize ? current : best;
  });
}

async function downloadTelegramFile(ctx: Context, fileId: string, destPath: string): Promise<string> {
  const file = await ctx.api.getFile(fileId);
  if (!file.file_path) {
    throw new Error('Telegram did not provide file_path for this image.');
  }

  const fileUrl = getTelegramFileUrl(config.TELEGRAM_BOT_TOKEN, file.file_path);
  await downloadFileSecure(fileUrl, destPath, { proxyUrl: telegramProxyUrl() });

  return file.file_path;
}

function getMediaType(filePath: string): string {
  const ext = path.extname(filePath).toLowerCase();
  const mimeTypes: Record<string, string> = {
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.png': 'image/png',
    '.gif': 'image/gif',
    '.webp': 'image/webp',
  };
  return mimeTypes[ext] || 'image/jpeg';
}

async function handleSavedImage(
  ctx: Context,
  savedPath: string,
  caption?: string
): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  if (!keyInfo) return;
  const { sessionKey } = keyInfo;

  const session = sessionManager.getSession(sessionKey);
  if (!session) return;

  const captionText = caption?.trim();
  const noteLines = [
    'User sent an image.',
    `Saved at: ${savedPath}`,
    captionText ? `Caption: "${captionText}"` : 'Caption: (none)',
    'The image is attached as a vision input — you can see it directly.',
    'If the caption includes a question or request, answer it. Otherwise, describe what you see and ask if they want any analysis or edits.',
  ];

  const agentPrompt = noteLines.join('\n');
  await runUploadTurn(ctx, sessionKey, agentPrompt, [imageAttachment(savedPath)]);
}

/** A saved image as vision input for the turn. */
export function imageAttachment(savedPath: string): ImageAttachment {
  // Read image as base64 for multimodal vision input
  const data = fs.readFileSync(savedPath).toString('base64');
  // savedPath is what the prompt names in "Saved at:", and naming it is
  // what makes claude attach it — so hand the provider that same
  // path rather than letting it stage a duplicate copy of the same picture.
  return { data, mediaType: getMediaType(savedPath), path: savedPath };
}

/**
 * Send the note an upload became to Claude as a turn, behind any turn already
 * running. The memory guard and the error replies are the typed path's, so a
 * dropped or undelivered upload gets ↩️ Send it again with its images.
 */
export async function runUploadTurn(
  ctx: Context,
  sessionKey: string,
  agentPrompt: string,
  images?: ImageAttachment[],
): Promise<void> {
  const imagePaths = images?.flatMap((image) => (image.path ? [image.path] : []));
  const resend: Resendable = { prompt: agentPrompt, upload: true, ...(imagePaths?.length ? { imagePaths } : {}) };
  await runQueuedTurn(ctx, sessionKey, agentPrompt, 'Upload', async () => {
    if (!await guardTurn(ctx, sessionKey, resend)) return;
    const startTime = Date.now();

    await withStreamingTurn(ctx, sessionKey, agentPrompt, async (abortController) => {
      const response = await sendToAgent(sessionKey, agentPrompt, {
        ...progressCallbacks(ctx),
        abortController,
        images,
        telegramCtx: ctx,
      });

      await messageSender.finishStreaming(ctx, response.text);
      await relayCatchUpIfMissed(ctx, sessionKey, response);
      await messageSender.sendCompletionNotification(ctx, Date.now() - startTime);
      await closeTurn(ctx, sessionKey, response, agentPrompt);
    });
  }, resend);
}

/** Drop a download that turned out not to be an image, and say so. */
function requireValidImage(destPath: string): void {
  // Validate file content via magic bytes (defense against spoofed MIME types)
  let isValid = false;
  try {
    isValid = isValidImageFile(destPath);
  } catch {
    // Validation threw — treat as invalid
  }
  if (!isValid) {
    if (fs.existsSync(destPath)) fs.unlinkSync(destPath);
    throw new Error('Downloaded file is not a valid image.');
  }
  if (!fs.readFileSync(destPath).length) {
    throw new Error('Downloaded image is empty.');
  }
}

/**
 * Save a photo under `uploadsDir` and return where it went. `stamp` starts the
 * file name, so photos saved together can be told apart.
 */
export async function savePhoto(
  ctx: Context,
  uploadsDir: string,
  photo: PhotoSize,
  stamp: string = String(Date.now()),
): Promise<string> {
  const safeUniqueId = sanitizeFileName(photo.file_unique_id);
  const destPath = path.join(uploadsDir, `photo_${stamp}_${safeUniqueId}.jpg`);

  const filePath = await downloadTelegramFile(ctx, photo.file_id, destPath);
  requireValidImage(destPath);

  // Get actual file type from magic bytes instead of trusting extension
  const actualType = getFileType(destPath);
  const rawExt = actualType?.extension || path.extname(filePath) || '.jpg';
  const ext = rawExt.startsWith('.') ? rawExt : `.${rawExt}`;
  const finalPath = ext && ext !== '.jpg'
    ? destPath.replace(/\.jpg$/, ext)
    : destPath;

  if (finalPath !== destPath) {
    fs.renameSync(destPath, finalPath);
  }
  return finalPath;
}

/** Save an image sent as a file under `uploadsDir` and return where it went. */
export async function saveImageDocument(
  ctx: Context,
  uploadsDir: string,
  document: Document,
  stamp: string = String(Date.now()),
): Promise<string> {
  const originalName = document.file_name ? sanitizeFileName(document.file_name) : '';
  const ext = originalName.includes('.') ? '' : '.jpg';
  const baseName = originalName || `image_${stamp}_${document.file_unique_id}${ext}`;
  const destPath = path.join(uploadsDir, `${stamp}_${baseName}`);

  await downloadTelegramFile(ctx, document.file_id, destPath);
  requireValidImage(destPath);
  return destPath;
}

/** Save any other file under `uploadsDir` and return where it went. */
export async function saveDocument(
  ctx: Context,
  uploadsDir: string,
  document: Document,
  stamp: string = String(Date.now()),
): Promise<string> {
  const originalName = document.file_name ? sanitizeFileName(document.file_name) : `file_${document.file_unique_id}`;
  const destPath = path.join(uploadsDir, `${stamp}_${originalName}`);

  await downloadTelegramFile(ctx, document.file_id, destPath);
  if (!fs.existsSync(destPath) || fs.statSync(destPath).size === 0) {
    throw new Error('Downloaded document is empty.');
  }
  return destPath;
}

export async function handlePhoto(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  const messageId = ctx.message?.message_id;
  const messageDate = ctx.message?.date;
  const photos = ctx.message?.photo;

  if (!keyInfo || !messageId || !messageDate || !photos || photos.length === 0) return;
  const { sessionKey } = keyInfo;

  if (isStaleMessage(messageDate)) {
    console.log(`[Photo] Ignoring stale photo message ${messageId}`);
    return;
  }
  if (isDuplicate(messageId)) {
    console.log(`[Photo] Ignoring duplicate photo message ${messageId}`);
    return;
  }
  markProcessed(messageId);

  const session = await requireSession(ctx, sessionKey);
  if (!session) return;

  const largest = pickLargestPhoto(photos);
  const fileSizeBytes = largest.file_size || 0;
  const fileSizeMB = fileSizeBytes / (1024 * 1024);

  if (fileSizeMB > config.IMAGE_MAX_FILE_SIZE_MB) {
    await ctx.reply(
      `❌ Image too large (${fileSizeMB.toFixed(1)}MB).\n\nPlease send images under ${config.IMAGE_MAX_FILE_SIZE_MB}MB.`,
    );
    return;
  }

  const uploadsDir = ensureUploadsDir(session.workingDirectory);

  try {
    const finalPath = await savePhoto(ctx, uploadsDir, largest);
    await handleSavedImage(ctx, finalPath, ctx.message?.caption);
  } catch (error) {
    const errorMessage = sanitizeError(error);
    console.error('[Photo] Error:', errorMessage);
    await ctx.reply(`❌ Image error: ${errorMessage}`);
  }
}

/**
 * Handle non-image, non-audio document uploads (PDFs, .txt, .csv, .md, code
 * files, etc.). Saves to the project's uploads dir and prompts claude to
 * Read the file. Image and audio MIME types are filtered out before this
 * runs by the dispatcher in bot.ts.
 */
export async function handleTextDocument(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  const messageId = ctx.message?.message_id;
  const messageDate = ctx.message?.date;
  const document = ctx.message?.document;

  if (!keyInfo || !messageId || !messageDate || !document) return;
  const { sessionKey } = keyInfo;

  if (isStaleMessage(messageDate)) {
    console.log(`[Doc] Ignoring stale document ${messageId}`);
    return;
  }
  if (isDuplicate(messageId)) {
    console.log(`[Doc] Ignoring duplicate document ${messageId}`);
    return;
  }
  markProcessed(messageId);

  const session = await requireSession(ctx, sessionKey);
  if (!session) return;

  const fileSizeMB = (document.file_size || 0) / (1024 * 1024);
  if (fileSizeMB > config.DOCUMENT_MAX_FILE_SIZE_MB) {
    await ctx.reply(
      `❌ Document too large (${fileSizeMB.toFixed(1)}MB). Limit: ${config.DOCUMENT_MAX_FILE_SIZE_MB}MB.`,
    );
    return;
  }

  const uploadsDir = ensureUploadsDir(session.workingDirectory);
  const originalName = document.file_name ? sanitizeFileName(document.file_name) : `file_${document.file_unique_id}`;

  try {
    const destPath = await saveDocument(ctx, uploadsDir, document);

    const caption = ctx.message?.caption?.trim();
    const noteLines = [
      `User sent a file: ${document.file_name ?? originalName}`,
      `Saved at: ${destPath}`,
      caption ? `Caption: "${caption}"` : 'Caption: (none)',
      'Use the Read tool to read its contents. For PDFs use Read with `pages` for large files.',
      'If the caption asks a question, answer it based on the file. Otherwise summarize the contents and ask if they want a specific analysis.',
    ];
    const agentPrompt = noteLines.join('\n');
    await runUploadTurn(ctx, sessionKey, agentPrompt);
  } catch (error) {
    const errorMessage = sanitizeError(error);
    console.error('[Doc] Error:', errorMessage);
    await ctx.reply(`❌ Document error: ${errorMessage}`);
  }
}

export async function handleImageDocument(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  const messageId = ctx.message?.message_id;
  const messageDate = ctx.message?.date;
  const document = ctx.message?.document;

  if (!keyInfo || !messageId || !messageDate || !document) return;
  const { sessionKey } = keyInfo;

  // Only handle image documents
  if (!document.mime_type || !document.mime_type.startsWith('image/')) {
    return;
  }

  if (isStaleMessage(messageDate)) {
    console.log(`[ImageDoc] Ignoring stale document ${messageId}`);
    return;
  }
  if (isDuplicate(messageId)) {
    console.log(`[ImageDoc] Ignoring duplicate document ${messageId}`);
    return;
  }
  markProcessed(messageId);

  const session = await requireSession(ctx, sessionKey);
  if (!session) return;

  const fileSizeBytes = document.file_size || 0;
  const fileSizeMB = fileSizeBytes / (1024 * 1024);

  if (fileSizeMB > config.IMAGE_MAX_FILE_SIZE_MB) {
    await ctx.reply(
      `❌ Image too large (${fileSizeMB.toFixed(1)}MB).\n\nPlease send images under ${config.IMAGE_MAX_FILE_SIZE_MB}MB.`,
    );
    return;
  }

  const uploadsDir = ensureUploadsDir(session.workingDirectory);

  try {
    const destPath = await saveImageDocument(ctx, uploadsDir, document);
    await handleSavedImage(ctx, destPath, ctx.message?.caption);
  } catch (error) {
    const errorMessage = sanitizeError(error);
    console.error('[ImageDoc] Error:', errorMessage);
    await ctx.reply(`❌ Image error: ${errorMessage}`);
  }
}
