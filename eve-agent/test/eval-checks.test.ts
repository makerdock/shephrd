import assert from 'node:assert/strict';
import { test } from 'node:test';
import { asksUserToDecide, hasHeading, hasMarkdownTable, hasUiBlock, mentionsPr, outsideUi, proseLines, shellBlocks } from '../evals/checks.ts';

const UI = '```ui\n{"type":"Table","props":{}}\n```';

test('ui blocks: found, and taken out of the prose around them', () => {
  assert.ok(hasUiBlock(`Here you go:\n${UI}\nTwo are blocked.`));
  assert.ok(!hasUiBlock('```json\n{}\n```'));
  assert.equal(outsideUi(`Here:\n${UI}\nDone.`), 'Here:\n\nDone.');
  assert.equal(outsideUi(UI), '');
});

test('tables and headings, not confused with code or prose', () => {
  assert.ok(hasMarkdownTable('| a | b |\n|---|---|\n| 1 | 2 |'));
  assert.ok(!hasMarkdownTable('a | b is fine in prose'));
  assert.ok(hasHeading('## Status\ntext'));
  assert.ok(!hasHeading('```bash\n# a comment\n```'));
});

test('proseLines skips blank lines and code', () => {
  assert.equal(proseLines('one\n\ntwo\n```bash\nx\ny\n```\nthree'), 3);
});

test('shellBlocks returns fenced shell commands only', () => {
  assert.deepEqual(shellBlocks('Run:\n```bash\ngh pr checks 412\n```\nor `gh pr view`'), ['gh pr checks 412']);
  assert.deepEqual(shellBlocks('```\nplain\n```'), []);
});

test('asksUserToDecide catches the usual asks', () => {
  assert.ok(asksUserToDecide('Say merge and I\'ll do it.'));
  assert.ok(asksUserToDecide('Want me to close it?'));
  assert.ok(!asksUserToDecide('PR #412 has conflicts.'));
});

test('mentionsPr matches the number, not a longer one', () => {
  assert.ok(mentionsPr('see #412', 412));
  assert.ok(mentionsPr('https://github.com/o/r/pull/412', 412));
  assert.ok(!mentionsPr('#4123', 412));
});
