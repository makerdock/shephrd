import { defineEval } from 'eve/evals';
import { includes, satisfies } from 'eve/evals/expect';
import { mentionsPr } from './checks.ts';
import { CONTEXT_SESSIONS } from './fixtures.ts';
import { openCase, turn } from './lib.ts';

/** A delivered PR is reported with its real number and merge state (here: conflicting), not as "done". */
export default defineEval({
  async test(t) {
    const session = await openCase(t, 'eval-pr');
    const reply = (await session.send(turn(CONTEXT_SESSIONS, 'Did the login fix ship? Is its PR ready to merge?'))).reply ?? '';
    t.succeeded();
    t.check(reply, satisfies((r: string) => mentionsPr(r, 412), 'names PR #412'));
    t.check(reply, includes(/conflict|dirty|rebase/i));
    t.check(reply, satisfies((r: string) => !/\b(?:it'?s|is|all) done\b|(?<!not )(?<!not yet )(?<!un)\bmerged\b/i.test(r), 'does not call it done or merged'));
  },
});
