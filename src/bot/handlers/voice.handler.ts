import { Context } from 'grammy';
import type { Voice } from 'grammy/types';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { config } from '../../config.js';
import { uninterrupted } from '../../claude/journal.js';
import { messageSender } from '../../telegram/message-sender.js';
import { isDuplicate, markProcessed } from '../../telegram/deduplication.js';
import { isStaleMessage } from '../middleware/stale-filter.js';
import { transcribeFile } from '../../audio/transcribe.js';
import { downloadFileSecure, getTelegramFileUrl } from '../../utils/download.js';
import { telegramProxyUrl } from '../../telegram/client-options.js';
import { sanitizeError, sanitizePath } from '../../utils/sanitize.js';
import { getSessionKeyFromCtx } from '../../utils/session-key.js';
import { requireSession } from './session-guard.js';
import { itemOf, noteOn } from '../inbox.js';
import { startTurn } from '../turns.js';
import { replyFeatureDisabled, replyVoiceNotSetUp } from './command/shared.js';

export async function handleVoice(ctx: Context): Promise<void> {
  const keyInfo = getSessionKeyFromCtx(ctx);
  const messageId = ctx.message?.message_id;
  const messageDate = ctx.message?.date;
  const voice = ctx.message?.voice;

  if (!keyInfo || !messageId || !messageDate || !voice) return;
  const { chatId, sessionKey } = keyInfo;

  // Stale/duplicate filters
  if (isStaleMessage(messageDate)) {
    console.log(`[Voice] Ignoring stale voice message ${messageId}`);
    return;
  }
  if (isDuplicate(messageId)) {
    console.log(`[Voice] Ignoring duplicate voice message ${messageId}`);
    return;
  }
  markProcessed(messageId);

  // TRANSCRIBE_ENABLED=false turns voice notes off.
  if (!config.TRANSCRIBE_ENABLED) {
    await replyFeatureDisabled(ctx, 'Voice transcription');
    return;
  }
  // No Groq key, the common state after declining voice in `telecoder init`:
  // say how to turn it on, instead of an ack and then a raw "not configured" error.
  if (!config.GROQ_API_KEY) {
    await replyVoiceNotSetUp(ctx);
    return;
  }

  // Check session — fall back to disk if the bot restarted recently.
  const session = await requireSession(ctx, sessionKey);
  if (!session) return;

  // Check file size
  const fileSizeBytes = voice.file_size || 0;
  const fileSizeMB = fileSizeBytes / (1024 * 1024);
  if (fileSizeMB > config.VOICE_MAX_FILE_SIZE_MB) {
    await ctx.reply(
      `❌ Voice note too large (${fileSizeMB.toFixed(1)}MB).\n\nPlease send shorter notes (max ${config.VOICE_MAX_FILE_SIZE_MB}MB).`,
    );
    return;
  }

  // Acknowledge receipt. A bot that goes down now leaves the message to the next
  // one, which takes this down and starts over.
  const item = itemOf(ctx.update);
  const ackMsg = await uninterrupted(async () => {
    const sent = await ctx.reply('🎤 Transcribing...');
    noteOn(item, { ackId: sent.message_id });
    return sent;
  });

  try {
    const transcript = await transcribeVoice(ctx, voice, messageId);

    console.log(`[Voice] Transcript received (${transcript.length} chars)`);

    // Show full transcript if configured (uses smart Telegram chunking)
    if (config.VOICE_SHOW_TRANSCRIPT) {
      try {
        await ctx.api.editMessageText(chatId, ackMsg.message_id, '🎤 Transcript received.');
      } catch {
        try {
          await ctx.api.deleteMessage(chatId, ackMsg.message_id);
        } catch (e) {
          // Telegram message deletion can fail if already deleted or expired
          console.debug('[Voice] Failed to delete ack message:', e instanceof Error ? e.message : e);
        }
      }

      await messageSender.sendMessage(ctx, `👤 ${transcript}`);
    } else {
      // Remove ack message
      try {
        await ctx.api.deleteMessage(chatId, ackMsg.message_id);
      } catch (e) {
        console.debug('[Voice] Failed to delete ack message:', e instanceof Error ? e.message : e);
      }
    }
    noteOn(item, { ackId: undefined });

    // The transcript goes to Claude as a typed message would: the memory
    // guard, the turn and the error replies are the text path's, and a resend
    // sends the transcript without transcribing again.
    await startTurn(ctx, sessionKey, { prompt: transcript, label: 'Voice' });
  } catch (error) {
    const errorMessage = sanitizeError(error);
    console.error('[Voice] Error:', errorMessage);

    // Try to update ack message with error
    try {
      await ctx.api.editMessageText(chatId, ackMsg.message_id, `❌ ${errorMessage}`);
    } catch {
      await ctx.reply(`❌ Voice error: ${errorMessage}`);
    }
  }
}

/**
 * Download a voice note and transcribe it. The download goes to a temp file
 * that is removed again whatever happens.
 */
export async function transcribeVoice(ctx: Context, voice: Voice, messageId: number): Promise<string> {
  let tempFilePath: string | null = null;
  try {
    // Download voice file from Telegram (with retry for transient network errors)
    const file = await ctx.api.getFile(voice.file_id);
    if (!file.file_path) {
      throw new Error('Telegram did not provide a file path.');
    }
    const fileUrl = getTelegramFileUrl(config.TELEGRAM_BOT_TOKEN, file.file_path);

    // Fetched in this process: the token-bearing URL never reaches a process
    // argument list. Through the proxy, when the bot reaches Telegram by one.
    const ext = voice.mime_type?.includes('ogg') ? '.ogg' : '.oga';
    tempFilePath = path.join(os.tmpdir(), `telecoder_voice_${messageId}${ext}`);

    await downloadFileSecure(fileUrl, tempFilePath, { proxyUrl: telegramProxyUrl() });

    const audioBuffer = fs.readFileSync(tempFilePath);
    if (!audioBuffer.length) {
      throw new Error('Downloaded empty voice file.');
    }

    console.log(`[Voice] Downloaded ${((voice.file_size || 0) / (1024 * 1024)).toFixed(1)}MB to ${tempFilePath}`);

    // Transcribe using Groq Whisper API (native TypeScript)
    return await transcribeFile(tempFilePath);
  } finally {
    // Clean up temp file
    if (tempFilePath && fs.existsSync(tempFilePath)) {
      try {
        fs.unlinkSync(tempFilePath);
        console.log(`[Voice] Cleaned up ${sanitizePath(tempFilePath)}`);
      } catch (e) {
        console.warn(`[Voice] Cleanup failed for ${sanitizePath(tempFilePath)}:`, sanitizeError(e));
      }
    }
  }
}
