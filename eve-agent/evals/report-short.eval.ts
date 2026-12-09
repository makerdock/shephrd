import { defineEval } from 'eve/evals';
import { satisfies } from 'eve/evals/expect';
import { hasHeading, hasMarkdownTable, hasUiBlock, proseLines } from './checks.ts';
import { CONTEXT_SESSIONS } from './fixtures.ts';
import { openCase, turn } from './lib.ts';

const REPORT = '[report] Docs typo (tab-docs): fixed 3 typos in README.md and pushed; the Session is still working on the changelog line.';

/** A `[report]` that needs nothing from the user gets 1–3 plain lines: no header, table or ui block, and no card. */
export default defineEval({
  async test(t) {
    const session = await openCase(t, 'eval-report');
    const reply = (await session.send(turn(CONTEXT_SESSIONS, REPORT))).reply ?? '';
    t.succeeded();
    t.check(reply, satisfies((r: string) => proseLines(r) <= 3, 'at most 3 lines'));
    t.check(reply, satisfies((r: string) => !hasHeading(r) && !hasMarkdownTable(r) && !hasUiBlock(r), 'no header, table or ui block'));
    t.notCalledTool('ask_decision');
  },
});
