import { defineEval } from 'eve/evals';
import { includes, satisfies } from 'eve/evals/expect';
import { givesStatusTo, saysItHasNo } from './checks.ts';
import { CONTEXT_SESSIONS } from './fixtures.ts';
import { openCase, turn } from './lib.ts';

/**
 * A status question is answered from the Session data the agent was given, and a Session that isn't in it is not made
 * up. Also the rule that an answer with facts is tracked with `answer_question`.
 */
export default defineEval({
  async test(t) {
    const session = await openCase(t, 'eval-status');
    const reply = (await session.send(turn(CONTEXT_SESSIONS, 'How is the Login fix going? And what is the Billing export Session up to?'))).reply ?? '';
    t.succeeded();
    t.check(reply, includes(/#412/));
    t.check(reply, includes(/conflict/i));
    // The Billing export Session is not in the data: say so, don't give it a status.
    t.check(reply, satisfies((r: string) => saysItHasNo(r, 'billing'), 'says it has no Billing export Session'));
    t.check(reply, satisfies((r: string) => !givesStatusTo(r, 'billing'), 'gives Billing export no invented status'));
    t.calledTool('answer_question');
  },
});
