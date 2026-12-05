// Reads the newest login code Telegram sent the test account, from the account's
// logged-in Telegram Web profile in ../demo-videos, and writes it to
// .session/code for login.mjs. Prints only whether it found one.
import { firefox } from 'playwright-core';
import { writeFile } from 'node:fs/promises';

const profile = new URL('../demo-videos/.session/profile', import.meta.url).pathname;
const dir = new URL('./.session/', import.meta.url).pathname;

const context = await firefox.launchPersistentContext(profile, { headless: true, viewport: { width: 800, height: 1000 } });
try {
  const page = context.pages()[0] ?? (await context.newPage());
  // 777000 is Telegram's own service chat, where login codes arrive.
  await page.goto('https://web.telegram.org/k/#777000', { waitUntil: 'domcontentloaded' });
  let code = null;
  for (let i = 0; i < 60 && !code; i++) {
    await page.waitForTimeout(2000);
    const texts = await page.locator('.bubble').allInnerTexts().catch(() => []);
    const last = texts.reverse().find((t) => /^Login code: \d{5,6}\b/.test(t));
    code = last?.match(/^Login code: (\d{5,6})\b/)?.[1] ?? null;
  }
  if (!code) { console.log('no code found'); process.exitCode = 1; }
  else { await writeFile(dir + 'code', code, { mode: 0o600 }); console.log('code written'); }
} finally {
  await context.close();
}
