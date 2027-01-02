/**
 * The files that bots sent, for the web app to show and download.
 *
 * Each opens in a tab of its own, at an address on the app's own site. What is in
 * it can be anything, also a page with scripts that came from elsewhere. So
 * what could run a script is in a sandbox: it is of no site then, and gets at nothing
 * of the app's. Markdown is made into a page here, as Claude's replies are, and
 * what isn't known to be harmless is only text, or a download.
 */

import * as fs from 'fs';
import type * as http from 'http';
import * as path from 'path';
import { pipeline } from 'stream/promises';
import type { FeedFile } from '../telegram/chat-feed-file.js';
import { HEADERS } from './headers.js';
import { escapeHtml, markdownToHtml } from './markdown-html.js';
import type { ItemFile } from './protocol.js';

/** The id of a file, and then its name, which is for the browser only. */
export const FILE_PATH = /^\/file\/([0-9a-f]{32})\/[^/]*$/;

const PICTURES: Record<string, string> = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif',
  '.bmp': 'image/bmp', '.ico': 'image/x-icon', '.svg': 'image/svg+xml',
};
const TYPES: Record<string, string> = {
  ...PICTURES,
  '.html': 'text/html; charset=utf-8', '.htm': 'text/html; charset=utf-8', '.pdf': 'application/pdf',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac',
};
const MARKDOWN = new Set(['.md', '.markdown']);
/** A longer one shows as it is: it would hold up everybody else to make a page of it. */
const MAX_MARKDOWN_BYTES = 1024 * 1024;
/** How much of a file is looked at to tell whether it's text. */
const SAMPLE_BYTES = 8192;

const SANDBOX = 'sandbox allow-scripts allow-modals allow-downloads allow-popups allow-popups-to-escape-sandbox; frame-ancestors \'none\'';
/** For what runs no scripts. The browser makes a page around it, with a style and the file itself in it. */
const HARMLESS = "default-src 'none'; img-src 'self' data:; media-src 'self'; object-src 'self'; style-src 'unsafe-inline'; frame-ancestors 'none'";

const extensionOf = (name: string) => path.extname(name).toLowerCase();
const encodeName = (name: string) => encodeURIComponent(name).replace(/['()*]/g, (char) => `%${char.charCodeAt(0).toString(16).toUpperCase()}`);

/** A file as the app is told of it. */
export function itemFile({ id, name, size }: FeedFile): ItemFile {
  return {
    name,
    ...(size === undefined ? {} : { size }),
    ...(id ? { url: `/file/${id}/${encodeName(name)}` } : {}),
    ...(id && Object.hasOwn(PICTURES, extensionOf(name)) ? { picture: true as const } : {}),
  };
}

async function isText(file: fs.promises.FileHandle): Promise<boolean> {
  const { buffer, bytesRead } = await file.read(Buffer.alloc(SAMPLE_BYTES), 0, SAMPLE_BYTES, 0);
  const sample = buffer.subarray(0, bytesRead);
  if (sample.includes(0)) return false;
  try {
    // The last character may be cut off.
    new TextDecoder('utf-8', { fatal: true }).decode(sample, { stream: true });
    return true;
  } catch {
    return false;
  }
}

function markdownPage(name: string, markdown: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<title>${escapeHtml(name)}</title>
<meta name="viewport" content="width=device-width">
<meta name="color-scheme" content="dark light">
<link rel="icon" href="/icon.svg">
<link rel="stylesheet" href="/app.css">
</head>
<body class="document"><article class="item">${markdownToHtml(markdown)}</article></body>
</html>
`;
}

/** The part that is asked for, as a player does to skip ahead. Undefined for all of it, and null for one that isn't there. */
function partOf(range: string | undefined, size: number): { start: number; end: number } | undefined | null {
  const [, from, to] = /^bytes=(\d*)-(\d*)$/.exec(range ?? '') ?? [];
  if (!from && !to) return undefined;
  const start = from ? Number(from) : Math.max(0, size - Number(to));
  const end = from && to ? Math.min(Number(to), size - 1) : size - 1;
  return start <= end ? { start, end } : null;
}

/** Answer a request with a file. False when it isn't there. */
export async function serveFile(
  request: http.IncomingMessage, response: http.ServerResponse, { name, path: at }: { name: string; path: string }, download: boolean,
): Promise<boolean> {
  let file: fs.promises.FileHandle;
  try {
    file = await fs.promises.open(at);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  try {
    const { size } = await file.stat();
    const extension = extensionOf(name);
    const headers: Record<string, string> = {
      ...HEADERS,
      // Signing a browser out should leave nothing behind.
      'Cache-Control': 'no-store',
    };
    if (!download && MARKDOWN.has(extension) && size <= MAX_MARKDOWN_BYTES && await isText(file)) {
      const page = markdownPage(name, await file.readFile('utf-8'));
      response.writeHead(200, { ...headers, 'Content-Type': 'text/html; charset=utf-8' });
      response.end(page);
      return true;
    }
    const known = Object.hasOwn(TYPES, extension) ? TYPES[extension]! : undefined;
    const type = known ?? (await isText(file) ? 'text/plain; charset=utf-8' : undefined);
    const part = partOf(request.headers.range, size);
    Object.assign(headers, {
      'Content-Type': type ?? 'application/octet-stream',
      'Content-Disposition': `${download || !type ? 'attachment' : 'inline'}; filename*=UTF-8''${encodeName(name)}`,
      'Content-Security-Policy': /html|svg/.test(type ?? '') ? SANDBOX : HARMLESS,
      'Accept-Ranges': 'bytes',
    });
    if (part === null) {
      response.writeHead(416, { ...headers, 'Content-Range': `bytes */${size}` });
      response.end();
      return true;
    }
    const { start, end } = part ?? { start: 0, end: size - 1 };
    response.writeHead(part ? 206 : 200, {
      ...headers, 'Content-Length': String(end - start + 1), ...(part ? { 'Content-Range': `bytes ${start}-${end}/${size}` } : {}),
    });
    if (size === 0) response.end();
    else await pipeline(file.createReadStream({ start, end, autoClose: false }), response);
    return true;
  } catch (err) {
    // The browser had enough, as when a tab is closed or a player skips ahead.
    if ((err as NodeJS.ErrnoException).code === 'ERR_STREAM_PREMATURE_CLOSE') return true;
    throw err;
  } finally {
    await file.close();
  }
}
