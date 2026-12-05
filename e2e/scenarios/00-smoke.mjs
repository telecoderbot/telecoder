// The bot starts, takes a message from the test account and answers it.
export default {
  async run({ user }) {
    const sent = await user.send('Reply with exactly the word PONG and nothing else.');
    await user.waitFor((m) => /\bPONG\b/.test(m.text), { after: sent.id, what: 'a reply saying PONG' });
    await user.waitForQuiet({ after: sent.id });
  },
};
