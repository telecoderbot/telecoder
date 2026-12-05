// /threadkeep and /threadcleanup: three finished threads, one kept. The
// cleanup list leaves the kept one alone (📌, under "Left alone"), offers the
// other two ticked unless Haiku saw loose ends (the spare one has some), and deletes only what is
// ticked when Delete is tapped. Whether the deleted thread is really gone is
// asked of Telegram, by sending into it; the other two still take messages.
//
// Only this bot's chat with the test account is touched: /threadcleanup works
// on the chat it is sent in.

export default {
  async run({ user, log }) {
    async function turn(t, text) {
      const sent = await user.send(text, { thread: t });
      await user.waitForReply({ thread: t, after: sent.id });
    }
    const done = await user.createThread('Done thread');
    await turn(done, 'Reply with only OK.');
    const kept = await user.createThread('Kept thread');
    await turn(kept, 'Reply with only OK.');
    // Unfinished work, for Haiku's loose-ends check to notice.
    const spare = await user.createThread('Spare thread');
    await turn(spare, "I'm halfway through renaming the config keys: three files are still to do, " +
      "and we'll pick it up tomorrow. Don't change anything now, just reply with only: OK, three files still to do.");

    // /threadkeep in a thread the user named: kept, without renaming it.
    const keepSent = await user.send('/threadkeep', { thread: kept });
    const keepReply = await user.waitFor((m) => m.thread === kept && /Kept\./.test(m.text),
      { after: keepSent.id, what: 'the /threadkeep confirmation', timeout: 30_000 });
    if (!/name is the one you gave it/.test(keepReply.text)) log(`note: no "name you gave it" line: ${keepReply.text}`);
    const again = await user.send('/threadkeep', { thread: kept });
    await user.waitFor((m) => m.thread === kept && /already kept/.test(m.text),
      { after: again.id, what: 'the "already kept" answer', timeout: 30_000 });

    // The list, from the chat itself (no thread), every idle thread offered.
    const asked = await user.send('/threadcleanup 0');
    const list = await user.waitFor((m) => /Clean up threads/.test(m.text) && m.buttons.length > 0,
      { after: asked.id, what: 'the cleanup list', timeout: 90_000 });
    const rowOf = (view, name) => view.buttons.flat().find((b) => b.text.includes(name));
    if (rowOf(list, 'Kept thread')) throw new Error(`The kept thread is offered: ${list.buttons.flat().map((b) => b.text).join(' | ')}`);
    if (!/📌 Kept thread: kept/.test(list.text)) throw new Error(`The kept thread isn't listed as left alone: ${list.text}`);
    for (const name of ['Done thread', 'Spare thread']) {
      if (!rowOf(list, name)) throw new Error(`"${name}" isn't offered: ${list.buttons.flat().map((b) => b.text).join(' | ')}`);
    }

    // Haiku's guesses vary, so they're only noted; the run decides by ticking.
    const verdict = (name) => (rowOf(list, name).text.includes('⚠️') ? 'loose ends' : 'done');
    log(`Haiku: Done thread ${verdict('Done thread')}, Spare thread ${verdict('Spare thread')}`);
    if (rowOf(list, 'Spare thread').text.includes('⚠️') && !rowOf(list, 'Spare thread').text.startsWith('⬜')) {
      throw new Error(`A thread marked ⚠️ starts ticked: ${rowOf(list, 'Spare thread').text}`);
    }

    // Done is to go, Spare to stay, whatever Haiku guessed.
    let view = list;
    for (const [name, want] of [['Done thread', '☑️'], ['Spare thread', '⬜']]) {
      if (!rowOf(view, name).text.startsWith(want)) {
        await user.tap(view, (b) => b.text.includes(name));
        view = await user.waitFor((m) => m.id === list.id && rowOf(m, name)?.text.startsWith(want),
          { after: list.id - 1, what: `"${name}" ${want}`, timeout: 30_000 });
      }
    }
    const go = view.buttons.flat().find((b) => /^🗑️ Delete/.test(b.text));
    if (!go) throw new Error(`No Delete button: ${view.buttons.flat().map((b) => b.text).join(' | ')}`);
    const others = view.buttons.flat().filter((b) => /^☑️ (?!All)/.test(b.text) && !b.text.includes('Done thread'));
    if (others.length) log(`note: also ticked, from earlier scenarios: ${others.map((b) => b.text).join(' | ')}`);

    await user.tap(view, /^🗑️ Delete/);
    const report = await user.waitFor((m) => m.id === list.id && /^🧹 (Deleted|No threads deleted)/.test(m.text),
      { after: list.id - 1, what: 'the cleanup report', timeout: 60_000 });
    if (!/Deleted \d+ threads?/.test(report.text) || !/• Done thread/.test(report.text)) {
      throw new Error(`"Done thread" isn't reported deleted: ${report.text}`);
    }
    if (/Spare thread|Kept thread/.test(report.text)) throw new Error(`Deleted more than was ticked: ${report.text}`);

    // Ask Telegram: a message sent into the deleted thread lands in the chat
    // itself (Telegram drops the thread rather than refusing it), where the
    // bot answers /threadkeep with "send it inside a thread".
    const probe = await user.send('/threadkeep', { thread: done });
    if (probe.thread === done) throw new Error('"Done thread" still takes messages after the cleanup');
    await user.waitFor((m) => m.thread === null && /inside the thread/.test(m.text),
      { after: probe.id, what: 'the bot seeing the probe outside any thread', timeout: 30_000 });
    await turn(spare, 'Reply with only OK.');
    await turn(kept, 'Reply with only OK.');
  },
};
