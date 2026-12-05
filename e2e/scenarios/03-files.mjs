// Files both ways: a document sent to the bot reaches Claude, and a file Claude
// sends with telecoder_send_file arrives in the chat with what Claude wrote.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';

export default {
  async run({ user, runDir, name }) {
    const dir = path.join(runDir, name);
    mkdirSync(dir, { recursive: true });

    // In: a word only the file holds.
    const word = 'zebra' + randomBytes(3).toString('hex');
    const note = path.join(dir, 'note.txt');
    writeFileSync(note, `The secret word is ${word}.\n`);
    const sent = await user.sendFile(note, { caption: 'Read the attached file and reply with only the secret word in it.', forceDocument: true });
    await user.waitFor((m) => m.text.includes(word), { after: sent.id, what: 'the secret word from the file' });
    await user.waitForReply({ after: sent.id });

    // Out: a file Claude makes and sends.
    const token = 'out' + randomBytes(3).toString('hex');
    const ask = await user.send(`Write a file named result.txt containing exactly "${token}", then send it to me with the telecoder_send_file tool.`);
    const doc = await user.waitFor((m) => m.file && /result\.txt/.test(m.file), { after: ask.id, what: 'result.txt from the bot' });
    const saved = await user.download(doc, path.join(dir, 'result.txt'));
    const body = readFileSync(saved, 'utf8');
    if (!body.includes(token)) throw new Error(`result.txt holds "${body.trim().slice(0, 80)}", not ${token}`);
  },
};
