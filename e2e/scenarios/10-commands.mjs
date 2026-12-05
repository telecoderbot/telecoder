// `/commands <words>` searches the menu by name and description, with some
// spelling tolerance; a mistyped command gets "did you mean" buttons instead
// of a trip to Claude, and a tap runs the right one with the arguments as typed.
// No Claude turn anywhere: the bot answers all of it itself.

/** The commands a search reply lists, in order. */
const listed = (m) => [...m.text.matchAll(/^\/(\w+)/gm)].map((x) => x[1]);

export default {
  async run({ user }) {
    async function search(query) {
      const sent = await user.send(`/commands ${query}`);
      return user.waitFor((m) => /^🔎 /.test(m.text), { after: sent.id, what: `the search reply for "${query}"`, timeout: 30_000 });
    }

    // Every word has to match; a name match ranks above a description one.
    const both = await search('delete thread');
    const found = listed(both);
    if (found[0] !== 'threaddelete' || !found.includes('threadcleanup')) {
      throw new Error(`"delete thread" should find /threaddelete first, then /threadcleanup: ${found.join(' ')}`);
    }
    // A word of the description alone.
    const effort = listed(await search('reasoning'));
    if (!effort.includes('effort')) throw new Error(`"reasoning" should find /effort: ${effort.join(' ')}`);
    // A typo, when nothing matches as typed.
    const typo = listed(await search('modle'));
    if (!typo.includes('model')) throw new Error(`"modle" should find /model: ${typo.join(' ')}`);
    // Nothing at all.
    const none = await search('xyzzy');
    if (!/No command matches/.test(none.text)) throw new Error(`"xyzzy" should match nothing: ${none.text.slice(0, 200)}`);

    // The typo check asks Claude Code what it accepts here, which takes a
    // headless probe the first time; past 6 s the message would go on to
    // Claude unchecked. /projectcommands waits for that probe and caches it.
    const warm = await user.send('/projectcommands');
    await user.waitFor(() => true, { after: warm.id, what: 'the /projectcommands reply', timeout: 60_000 });

    const sent = await user.send('/comands model');
    const notice = await user.waitFor((m) => /Did you mean/.test(m.text), { after: sent.id, what: 'the "did you mean" notice', timeout: 30_000 });
    const labels = notice.buttons.flat().map((b) => b.text);
    if (!labels.includes('▶️ /commands model')) throw new Error(`No button for /commands with the arguments kept: ${labels.join(' | ')}`);
    if (!labels.some((t) => /^⤵️ \/comands to Claude Code/.test(t))) throw new Error(`No button sending it to Claude Code as typed: ${labels.join(' | ')}`);

    await user.tap(notice, '▶️ /commands model');
    const ran = await user.waitFor((m) => /^🔎 Commands matching model/.test(m.text), { after: sent.id, what: 'the corrected /commands model running', timeout: 30_000 });
    if (listed(ran)[0] !== 'model') throw new Error(`"model" should find /model first: ${listed(ran).join(' ')}`);
    const edited = await user.latest(notice);
    if (!/^▶️ \/commands model$/.test(edited.text.trim()) || edited.buttons.length) {
      throw new Error(`The notice should now just say what ran, without buttons: ${edited.text} ${JSON.stringify(edited.buttons)}`);
    }

    // The first message of a new thread, which has no session yet: the check
    // goes by the project the thread will open in (it used to wave it through).
    const t = await user.createThread('Typo first');
    const first = await user.send('/modle', { thread: t });
    const there = await user.waitFor((m) => m.thread === t && /Did you mean/.test(m.text), { after: first.id, what: 'the "did you mean" notice in a new thread', timeout: 30_000 });
    if (!there.buttons.flat().some((b) => b.text === '▶️ /model')) throw new Error(`No /model button in the new thread: ${JSON.stringify(there.buttons)}`);

    // And none of it reached Claude.
    const all = await user.waitForQuiet({ after: sent.id, quietMs: 6000 });
    const turn = all.find((m) => m.buttons.flat().some((b) => b.data === 'branch:pick'));
    if (turn) throw new Error(`Claude answered something: ${turn.text.slice(0, 200)}`);
  },
};
