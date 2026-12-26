// /tasks with two background shells: the tracked list, a task's detail, and
// its 📄 Output button, which drives claude's own /tasks overlay to that
// task's row and relays what it printed. Then 🔎 Ask claude: claude's list as
// a message of its own, with a button per row that opens that row's output.
// The two shells print different words, so a wrong row shows the wrong word.

import { haveStarted } from '../lib/background.mjs';

const SHELLS = {
  alpha: 'echo alpha-start; for i in $(seq 1 90); do echo alpha-tick $i; sleep 2; done',
  bravo: 'echo bravo-start; for i in $(seq 1 90); do echo bravo-tick $i; sleep 2; done',
};

export default {
  async run({ user }) {
    await haveStarted(
      user,
      'Start these two shell commands with the Bash tool, each in its own call with run_in_background set to true. ' +
      'Give them the descriptions "alpha ticker" and "bravo ticker". Don\'t wait for them or check their output: ' +
      'once both are started, reply with only STARTED.\n\n' +
      `alpha ticker: ${SHELLS.alpha}\nbravo ticker: ${SHELLS.bravo}`,
      'alpha-tick',
      'bravo-tick',
    );

    // The tracked list.
    const asked = await user.send('/tasks');
    const list = await user.waitFor((m) => /Active background tasks/.test(m.text), { after: asked.id, what: 'the /tasks list', timeout: 30_000 });
    if (!/Shells \(2\)/.test(list.text)) throw new Error(`Expected two shells listed: ${list.text}`);
    const first = list.text.match(/^\s*1\. (?:⚠️ )?(.*?) · /m)?.[1] ?? '';
    const word = /alpha/.test(first) ? 'alpha' : /bravo/.test(first) ? 'bravo' : undefined;
    if (!word) throw new Error(`Task 1 isn't one of the tickers: ${first}`);

    // Its detail, then 📄 Output: the overlay opened on that task's row.
    await user.tap(list, '1');
    const detail = await user.waitFor((m) => m.id === list.id && /📄 Output/.test(m.buttons.flat().map((b) => b.text).join()),
      { after: list.id - 1, what: 'task 1\'s detail with 📄 Output', timeout: 30_000 });
    if (!detail.text.includes(`${word} ticker`)) throw new Error(`The detail isn't task 1's: ${detail.text}`);
    await user.tap(detail, '📄 Output');
    const output = await user.waitFor((m) => m.id === list.id && /Claude's background view/.test(m.text),
      { after: list.id - 1, what: 'claude\'s view of task 1', timeout: 60_000 });
    const other = word === 'alpha' ? 'bravo' : 'alpha';
    if (!/Output:/.test(output.text)) throw new Error(`📄 Output didn't open a task's output: ${output.text}`);
    if (!new RegExp(`${word}-tick \\d`).test(output.text) || output.text.includes(`${other}-`)) {
      throw new Error(`📄 Output on the ${word} task shows something else: ${output.text}`);
    }
    // ← Back goes to the tracked detail.
    await user.tap(output, '← Back');
    await user.waitFor((m) => m.id === list.id && /📄 Output/.test(m.buttons.flat().map((b) => b.text).join()),
      { after: list.id - 1, what: '← Back to task 1\'s detail', timeout: 30_000 });

    // 🔎 Ask claude: its own list, a button per row, each opening that row.
    await user.tap(detail, '← Back to list');
    const back = await user.waitFor((m) => m.id === list.id && /Active background tasks/.test(m.text),
      { after: list.id - 1, what: 'the list again', timeout: 30_000 });
    await user.tap(back, '🔎 Ask claude');
    const theirs = await user.waitFor((m) => /Claude's background view/.test(m.text) && m.id > list.id,
      { after: list.id, what: 'claude\'s list', timeout: 60_000 });
    const rows = theirs.buttons.flat().map((b) => b.text).filter((t) => /^\d+$/.test(t));
    if (rows.length !== 2) throw new Error(`Expected a button per shell: ${JSON.stringify(theirs.buttons)}\n${theirs.text}`);
    for (const w of ['alpha', 'bravo']) {
      if (!theirs.text.includes(`${w}-start`)) throw new Error(`Claude's list doesn't show the ${w} shell: ${theirs.text}`);
    }
    // Which row is which, as claude draws them.
    const drawn = theirs.text.split('\n').filter((l) => /-start/.test(l));
    const second = /alpha/.test(drawn[1] ?? '') ? 'alpha' : 'bravo';
    await user.tap(theirs, '2');
    const row = await user.waitFor((m) => m.id === theirs.id && /Output:/.test(m.text),
      { after: theirs.id - 1, what: 'row 2\'s output', timeout: 60_000 });
    const not = second === 'alpha' ? 'bravo' : 'alpha';
    if (!new RegExp(`${second}-tick \\d`).test(row.text) || row.text.includes(`${not}-`)) {
      throw new Error(`Row 2 is the ${second} shell, but its output shows something else: ${row.text}`);
    }
  },
};
