// telecoder_ask_user with several questions: one form to step through. Each
// tap answers the current question, Submit sends all answers back to Claude.
const isOption = (q, i) => (b) => new RegExp(`^qf:[^:]+:o:${q}:${i}$`).test(b.data ?? '');

export default {
  async run({ user }) {
    const sent = await user.send(
      'Call the telecoder_ask_user tool once, with `questions` holding two questions: ' +
      '"Pick a color" with the options Red and Teal, and "Pick a size" with the options Small and Large. ' +
      'When it returns, reply with only my answers in the form COLOR=<color> SIZE=<size>.');
    const form = await user.waitFor((m) => m.buttons.flat().some(isOption(0, 1)), { after: sent.id, what: 'the form, on question 1' });
    await user.tap(form, isOption(0, 1)); // Teal

    // The form moves on to question 2 in the same message.
    await user.waitFor((m) => m.id === form.id && m.buttons.flat().some(isOption(1, 0)), { after: form.id - 1, what: 'the form, on question 2', timeout: 30_000 });
    await user.tap(await user.latest(form), isOption(1, 0)); // Small

    const ready = await user.waitFor((m) => m.id === form.id && m.buttons.flat().some((b) => /Submit/.test(b.text)), { after: form.id - 1, what: 'the Submit button', timeout: 30_000 });
    await user.tap(ready, /Submit/);

    const reply = await user.waitFor((m) => /COLOR=\W*Teal/i.test(m.text) && /SIZE=\W*Small/i.test(m.text), { after: form.id, what: 'Claude repeating the answers' });
    await user.waitForReply({ after: reply.id - 1 });
  },
};
