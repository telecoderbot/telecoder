// A vote in a poll Claude asked for reaches Claude, whose answer comes below the
// poll. A vote comes to the bot without saying in which chat or, where the
// access check looks for it, from whom.

export default {
  async run({ user }) {
    const sent = await user.send(
      'Call the telecoder_poll_user tool with the question "Pick a tree" and the options Oak and Elm. ' +
      'When it returns, reply with only TREE=<the option voted for>.');
    const poll = await user.waitFor((m) => m.file === 'poll', { after: sent.id, what: 'the poll' });
    await user.client.sendVote({ chatId: user.peer, message: poll.id, options: 1 });
    const reply = await user.waitFor((m) => /TREE=\W*Elm/i.test(m.text), { after: poll.id, what: 'Claude repeating the vote below the poll' });
    await user.waitForReply({ after: reply.id - 1 });
  },
};
