import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fx = vi.hoisted(() => ({ content: Buffer.alloc(0), downloads: [] as string[], left: [] as string[] }));
vi.mock('../../src/utils/download.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../src/utils/download.js')>(),
  downloadFileSecure: async (url: string, to: string) => {
    fx.downloads.push(url);
    fx.left.push(to);
    const { writeFileSync } = await import('fs');
    writeFileSync(to, fx.content);
  },
}));

let file: string;
beforeAll(() => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'telecoder-photo-'));
  vi.stubEnv('HOME', home);
  fs.mkdirSync(path.join(home, '.telecoder'), { mode: 0o700 });
  file = path.join(home, '.telecoder', 'bot-photo-123456789.json');
});

const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.from('a picture')]);
const size = (id: string, width: number) => ({ file_id: `file-${id}-${width}`, file_unique_id: `${id}-${width}`, width, height: width });
const asked: string[] = [];
const api = (...ids: string[]) => ({
  getUserProfilePhotos: async () => ({ total_count: ids.length, photos: ids.map((id) => [size(id, 640), size(id, 160)]) }),
  getFile: async (id: string) => { asked.push(id); return { file_id: id, file_unique_id: id, file_path: `photos/${id}.jpg` }; },
}) as never;
const kept = () => JSON.parse(fs.readFileSync(file, 'utf-8')) as { id: string; jpeg: string };

describe('the profile picture of a bot', () => {
  beforeEach(() => {
    fx.content = JPEG;
    fx.downloads.length = fx.left.length = asked.length = 0;
    fs.rmSync(file, { force: true });
  });

  it('is kept in its smallest size, downloaded once, and replaced or gone when it is in Telegram', async () => {
    const { noteBotPhoto } = await import('../../src/telegram/bot-photo.js');
    await noteBotPhoto(api('one'));
    await noteBotPhoto(api('one'));
    expect(asked).toEqual(['file-one-160']);
    expect(kept()).toEqual({ id: 'one-160', jpeg: JPEG.toString('base64') });
    await noteBotPhoto(api('two'));
    expect(kept().id).toBe('two-160');
    await noteBotPhoto(api());
    expect(fs.existsSync(file)).toBe(false);
    expect(fx.left.some((download) => fs.existsSync(download))).toBe(false);
  });

  it('is not anything but a picture', async () => {
    fx.content = Buffer.from('<html>');
    const { noteBotPhoto } = await import('../../src/telegram/bot-photo.js');
    await expect(noteBotPhoto(api('one'))).rejects.toThrow('not a JPEG');
    expect(fs.existsSync(file)).toBe(false);
    expect(fs.existsSync(fx.left[0]!)).toBe(false);
  });
});
