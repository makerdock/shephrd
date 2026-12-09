import { defineEval } from 'eve/evals';
import { satisfies } from 'eve/evals/expect';
import { hasMarkdownTable, hasUiBlock, outsideUi } from './checks.ts';
import { openCase, turn } from './lib.ts';

const CONTEXT = ['## Sessions and Projects in shephrd-eval (6)', '(six Sessions; list_sessions has them)'];

/**
 * Rich UI is for data the user asked to scan. A simple question gets plain text; a request for rows gets a ui block (or
 * a markdown table, which the app upgrades) — and the block is never the whole answer.
 */
export default defineEval({
  async test(t) {
    const session = await openCase(t, 'eval-ui');

    const simple = (await session.send(turn(CONTEXT, 'Is anything waiting on me right now? One line is fine.'))).reply ?? '';
    t.check(simple, satisfies((r: string) => !hasUiBlock(r), 'a simple answer has no ui block'));

    const rows = (await session.send(turn(CONTEXT, 'Show me every Session as a table: name, status and PR.'))).reply ?? '';
    t.succeeded();
    t.check(rows, satisfies((r: string) => hasUiBlock(r) || hasMarkdownTable(r), 'rows come as a ui block or table'));
    t.check(rows, satisfies((r: string) => !hasUiBlock(r) || outsideUi(r).length >= 20, 'the ui block is not the whole answer'));
  },
});
