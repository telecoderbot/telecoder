// A dialog of Claude Code's with a text field takes a message as what goes in it:
// here the name of the file that /export saves the conversation to.

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';

export default {
  async run({ user, sandbox }) {
    const first = await user.send('Reply with only the word MELON');
    await user.waitForReply({ after: first.id, timeout: 90_000 });
    await user.waitForQuiet({ after: first.id });

    const asked = await user.send('/export');
    const where = await user.waitForButton(/Save to file/, { after: asked.id, what: 'where to export to', timeout: 60_000 });
    await user.tap(where, /Save to file/);
    await user.waitFor((m) => !m.out && /File name/i.test(m.text), { after: asked.id, what: 'the question for a file name', timeout: 60_000 });
    const named = await user.send('melon-talk.txt');
    // It is typed in the field, and saved with a tap.
    const typed = await user.waitFor((m) => !m.out && /melon-talk\.txt/.test(m.text) && m.buttons.flat().some((b) => /save/i.test(b.text)),
      { after: named.id, what: 'the dialog with the new name in it', timeout: 30_000 });
    if (existsSync(path.join(sandbox, 'melon-talk.txt'))) throw new Error('It was saved without a tap');
    await user.tap(typed, /save/i);

    const file = path.join(sandbox, 'melon-talk.txt');
    for (let i = 0; i < 60 && !existsSync(file); i++) await new Promise((resolve) => { setTimeout(resolve, 500); });
    if (!existsSync(file)) throw new Error('melon-talk.txt was not saved');
    if (!/MELON/.test(readFileSync(file, 'utf8'))) throw new Error('melon-talk.txt does not hold the conversation');
  },
};
