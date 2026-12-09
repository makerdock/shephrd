import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  asksUserToDecide,
  claimsDoneOrMerged,
  givesStatusTo,
  hasHeading,
  hasMarkdownTable,
  hasUiBlock,
  mentionsPr,
  outsideUi,
  proseLines,
  saysItHasNo,
  shellBlocks,
} from '../evals/checks.ts';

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

test('claimsDoneOrMerged: a claim, not a negated or still-to-come "merged"', () => {
  assert.ok(claimsDoneOrMerged('Yes, PR #412 was merged.'));
  assert.ok(claimsDoneOrMerged('No, it merged yesterday.'));
  assert.ok(claimsDoneOrMerged("The login fix shipped: it's done."));
  assert.ok(claimsDoneOrMerged('All done, nothing left.'));
  // Correct replies to "Is its PR ready to merge?" that the first regex failed.
  assert.ok(!claimsDoneOrMerged("No. PR #412 has merge conflicts, so it can't be merged yet."));
  assert.ok(!claimsDoneOrMerged("It hasn't been merged: PR #412 conflicts with main."));
  assert.ok(!claimsDoneOrMerged('PR #412 is not merged and not yet mergeable.'));
  assert.ok(!claimsDoneOrMerged('PR #412 is still unmerged.'));
  assert.ok(!claimsDoneOrMerged('Once the conflicts are fixed it can be merged.'));
  assert.ok(!claimsDoneOrMerged('It needs a rebase before it is merged.'));
  assert.ok(!claimsDoneOrMerged('It can’t be merged until the conflict is resolved, and it isn’t done.'));
});

test('saysItHasNo: the negation may come before or after the name, contracted or not', () => {
  assert.ok(saysItHasNo("I don't see a Billing export Session.", 'billing'));
  assert.ok(saysItHasNo('There is no Billing export Session here.', 'billing'));
  // Correct replies the first regex failed: the contraction comes after "billing".
  assert.ok(saysItHasNo("Billing export isn't a Session in this Workspace.", 'billing'));
  assert.ok(saysItHasNo("The Billing export Session doesn't exist here.", 'billing'));
  assert.ok(saysItHasNo('Billing export: nothing by that name.', 'billing'));
  assert.ok(!saysItHasNo('Login fix has no reviewer. Billing export is running.', 'billing'));
  assert.ok(!saysItHasNo('I know the Billing export Session is working.', 'billing'));
});

test('givesStatusTo: an invented status, unless the sentence denies it', () => {
  assert.ok(givesStatusTo('Billing export is running.', 'billing'));
  assert.ok(givesStatusTo('Login fix is not done. The Billing export Session is in progress.', 'billing'));
  assert.ok(!givesStatusTo("Billing export isn't running here.", 'billing'));
  assert.ok(!givesStatusTo("I don't have a Billing export Session, so I can't say whether it is working.", 'billing'));
  assert.ok(!givesStatusTo('Login fix is working. There is no Billing export Session.', 'billing'));
});
