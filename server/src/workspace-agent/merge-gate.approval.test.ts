import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mergeApproval } from './merge-gate.ts';
import { DESTRUCTIVE_COMMAND, isReadOnlyCommand } from './shell-rules.ts';

test('ticket PRs into a fleet root branch merge unattended; main and unknown bases ask the user', () => {
  assert.equal(mergeApproval('fleet/share-links'), 'auto');
  assert.equal(mergeApproval('refs/heads/fleet/x-1'), 'auto');
  assert.equal(mergeApproval('main'), 'user');
  assert.equal(mergeApproval('master'), 'user');
  assert.equal(mergeApproval('develop', 'develop'), 'user');
  assert.equal(mergeApproval('release/1.0'), 'user');
  assert.equal(mergeApproval(undefined), 'user');
});

test('test, typecheck and build runs are allowlisted; destructive commands still are not', () => {
  for (const c of ['npm run lint', 'npm test', 'swift build', 'npm run build && npm test', 'node --test src/a.test.ts', 'cd mac && swift test']) assert.equal(isReadOnlyCommand(c), true, c);
  for (const c of ['npm install', 'npm run lint > out.txt', 'gh pr merge 5', 'git push origin main', 'rm -rf dist']) assert.equal(isReadOnlyCommand(c), false, c);
  assert.equal(DESTRUCTIVE_COMMAND.test('gh pr merge 5 --squash'), true);
});
