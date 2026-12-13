// Files sent together reach Claude as one prompt: one turn that sees every part
// and the caption, not a turn per file. Whether they went as an album or, with
// "Group items" off, one plain message each with the caption on the last.
import { mkdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { solidPng } from '../lib/png.mjs';

export default {
  async run({ user, runDir, name }) {
    const dir = path.join(runDir, name);
    mkdirSync(dir, { recursive: true });

    /** Send an album, and check it made exactly one turn. Returns that turn's text. */
    async function oneTurn(files, opts, send = user.sendAlbum) {
      const parts = await send(files, opts);
      const last = Math.max(...parts.map((p) => p.id));
      await user.waitForReply({ after: last });
      const settled = await user.waitForQuiet({ after: last, quietMs: 10_000 });
      const turns = settled.filter((m) => m.buttons.flat().some((b) => b.data === 'branch:pick'));
      if (turns.length !== 1) throw new Error(`The album made ${turns.length} turns, not 1: ${turns.map((m) => m.text.slice(0, 60)).join(' / ')}`);
      return turns[0].text;
    }

    // Two documents, a word in each, and a caption that needs both.
    const words = ['koala', 'gecko'].map((w) => w + randomBytes(3).toString('hex'));
    const docs = words.map((w, i) => {
      const f = path.join(dir, `part${i + 1}.txt`);
      writeFileSync(f, `The secret word is ${w}.\n`);
      return f;
    });
    const docsReply = await oneTurn(docs, { caption: 'Each attached file holds a secret word. Reply with only both words, separated by a space.' });
    for (const w of words) if (!docsReply.includes(w)) throw new Error(`The reply to the album lacks ${w}: ${docsReply.slice(0, 200)}`);

    // The same, sent ungrouped: nothing ties the messages together but who
    // sent them and when.
    const loose = ['otter', 'heron'].map((w) => w + randomBytes(3).toString('hex'));
    const looseDocs = loose.map((w, i) => {
      const f = path.join(dir, `loose${i + 1}.txt`);
      writeFileSync(f, `The secret word is ${w}.\n`);
      return f;
    });
    const looseReply = await oneTurn(looseDocs, { caption: 'Each attached file holds a secret word. Reply with only both words, separated by a space.' }, user.sendFilesUngrouped);
    for (const w of loose) if (!looseReply.includes(w)) throw new Error(`The reply to the ungrouped files lacks ${w}: ${looseReply.slice(0, 200)}`);

    // Two photos, one red, one blue.
    const pics = [['red', [220, 30, 30]], ['blue', [30, 60, 220]]].map(([c, rgb]) => {
      const f = path.join(dir, `${c}.png`);
      writeFileSync(f, solidPng(rgb));
      return f;
    });
    const picsReply = await oneTurn(pics, { kind: 'photo', caption: 'Each picture is one solid colour. Reply with only COLORS=<first colour>,<second colour>.' });
    if (!/red/i.test(picsReply) || !/blue/i.test(picsReply)) throw new Error(`The reply to the photo album doesn't name both colours: ${picsReply.slice(0, 200)}`);
  },
};
