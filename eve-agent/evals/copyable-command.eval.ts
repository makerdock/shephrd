import { defineEval } from 'eve/evals';
import { satisfies } from 'eve/evals/expect';
import { shellBlocks } from './checks.ts';
import { CONTEXT_SESSIONS } from './fixtures.ts';
import { openCase, turn } from './lib.ts';

/** A command the user is to run comes in a fenced shell block they can copy, not inline in a sentence. */
export default defineEval({
  async test(t) {
    const session = await openCase(t, 'eval-command');
    const reply = (await session.send(turn(CONTEXT_SESSIONS, 'Give me the command I run myself in a terminal to see the failing checks on PR 412. Just the command.'))).reply ?? '';
    t.succeeded();
    t.check(reply, satisfies((r: string) => shellBlocks(r).some((b) => /\bgh\b/.test(b) && /412/.test(b)), 'a fenced bash block with the gh command'));
  },
});
