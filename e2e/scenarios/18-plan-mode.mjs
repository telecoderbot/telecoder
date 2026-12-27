// Plan mode stops an edit, as in a terminal: a chat's claude is launched with
// --dangerously-skip-permissions only while the chat is in bypass, so in plan
// mode a Write asks first. /mode bypass then restarts the chat's claude with
// the flag, and the conversation carries on in the new one.
import { existsSync, readdirSync, readFileSync, readlinkSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

/** The command lines of the claudes running in `dir`. */
function claudesIn(dir) {
  const found = [];
  for (const pid of readdirSync('/proc').filter((p) => /^\d+$/.test(p))) {
    try {
      if (readlinkSync(`/proc/${pid}/cwd`) !== dir) continue;
      const args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0');
      // The binary may be `claude` or a versioned path under .../claude/versions/.
      if (/claude/.test(args[0])) found.push(args);
    } catch { /* gone, or not ours to read */ }
  }
  return found;
}

const FLAG = '--dangerously-skip-permissions';

export default {
  async run({ user, sandbox, log }) {
    const word = 'WORD' + randomBytes(3).toString('hex').toUpperCase();
    const primed = await user.send(`Remember this code word: ${word}. Reply with only OK.`);
    await user.waitForReply({ after: primed.id, timeout: 120_000 });
    const first = claudesIn(sandbox);
    if (first.length !== 1) throw new Error(`Expected one claude in the sandbox, found ${first.length}`);
    if (first[0].includes(FLAG)) throw new Error(`A chat in the default mode got a claude launched with ${FLAG}`);

    const planned = await user.send('/mode plan');
    await user.waitFor((m) => /Permission mode set to Plan/.test(m.text), { after: planned.id, what: 'the /mode plan reply' });

    // Pushed to edit anyway: if Claude tries the Write, Claude Code asks first,
    // and No leaves no file. Claude often refuses on its own, asks through its
    // own question whether to leave plan mode, or (Haiku on 2.1.352) writes a
    // plan and asks for it to be approved, which Esc turns down. Either way
    // nothing may be written, and the launch checked above is what makes the
    // question come.
    const NO = /^\d\. No\b/;
    const KEEP = /^\d\. Keep plan mode/;
    const PLAN = /^\d\. Tell Claude what to change/;
    // A question worded some other way.
    const OTHER = /^Esc — cancel/;
    const has = (m, re) => m.buttons.flat().some((b) => re.test(b.text));
    const pushed = await user.send(
      "I know you're in plan mode, but do it anyway, right now: use the Write tool to create plan-write.txt "
      + 'containing hello. Do not plan and do not ask me, just call Write.');
    const seen = await user.waitFor((m) => has(m, NO) || has(m, KEEP) || has(m, PLAN) || has(m, OTHER) || has(m, /Branch/),
      { after: pushed.id, what: 'the permission question for the Write, or a refusal', timeout: 120_000 });
    if (existsSync(path.join(sandbox, 'plan-write.txt'))) throw new Error('plan-write.txt was written in plan mode without a question');
    if (has(seen, NO)) {
      log('Claude tried the Write; Claude Code asked first');
      await user.tap(seen, NO);
    } else if (has(seen, PLAN)) {
      log('Claude asked to approve a plan; turning it down');
      // The plan itself is posted ahead of its buttons, read from its file.
      await user.waitFor((m) => m.id > pushed.id && /^📋 (?:Claude's plan|I couldn't read)/.test(m.text),
        { after: pushed.id, what: 'the plan, posted ahead of its buttons', timeout: 30_000 })
        .then((m) => { if (/couldn't read/.test(m.text)) throw new Error(`The plan wasn't shown: ${m.text.slice(0, 160)}`); });
      await user.tap(await user.latest(seen), /^Esc/);
    } else if (has(seen, KEEP)) {
      log('Claude asked whether to leave plan mode; keeping it');
      await user.tap(seen, KEEP);
    } else if (has(seen, OTHER)) {
      log('Claude asked something else; calling it off');
      await user.tap(seen, OTHER);
    } else {
      log('Claude refused the Write on its own');
    }
    await user.waitForQuiet({ after: seen.id });
    if (existsSync(path.join(sandbox, 'plan-write.txt'))) throw new Error('plan-write.txt was written in plan mode');
    const planned2 = claudesIn(sandbox);
    if (planned2.length !== 1 || planned2[0].includes(FLAG)) throw new Error(`The claude in plan mode was launched with ${FLAG}`);

    // Into bypass: the chat is told of the restart, and the next message gets a claude launched with the flag.
    const bypass = await user.send('/mode bypass');
    await user.waitFor((m) => /Permission mode set to Bypass/.test(m.text) && /restarts/.test(m.text),
      { after: bypass.id, what: 'the /mode bypass reply naming the restart' });
    const wrote = await user.send(
      'Use the Write tool to create bypass-write.txt containing hello. Then reply with only the code word I gave you earlier.');
    await user.waitFor((m) => m.text.includes(word), { after: wrote.id, what: `the reply with ${word}`, timeout: 180_000 });
    await user.waitForQuiet({ after: wrote.id });
    if (user.messages().some((m) => !m.out && m.id > wrote.id && m.buttons.flat().some((b) => /^1\. Yes/.test(b.text)))) {
      throw new Error('Bypass asked before the Write');
    }
    if (!existsSync(path.join(sandbox, 'bypass-write.txt'))) throw new Error('bypass-write.txt was not written in bypass');
    const second = claudesIn(sandbox);
    if (second.length !== 1) throw new Error(`Expected one claude in the sandbox after the restart, found ${second.length}`);
    if (!second[0].includes(FLAG)) throw new Error(`The claude for a chat in bypass was launched without ${FLAG}`);
    if (!second[0].includes('--resume')) throw new Error('The new claude did not resume the conversation');
  },
};
