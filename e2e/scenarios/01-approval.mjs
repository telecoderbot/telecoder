// A command that needs approval: the permission question reaches the chat as
// buttons, a tap on Yes lets it run, and the reply finishes.
// The sandbox's settings make every `touch` ask (lib/bot.mjs resetSandbox).
import { existsSync } from 'node:fs';
import path from 'node:path';

export default {
  async run({ user, sandbox }) {
    const sent = await user.send('Run exactly this command with the Bash tool, nothing else: touch approved.txt');
    const ask = await user.waitForButton(/^1\. Yes/, { after: sent.id, what: 'the permission question' });
    if (existsSync(path.join(sandbox, 'approved.txt'))) throw new Error('approved.txt exists before the tap');
    await user.tap(ask, /^1\. Yes/);
    await user.waitForReply({ after: ask.id });
    if (!existsSync(path.join(sandbox, 'approved.txt'))) throw new Error('approved.txt was not created after Yes');
  },
};
