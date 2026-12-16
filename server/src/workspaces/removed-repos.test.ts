import { test } from 'node:test';
import assert from 'node:assert/strict';
import { removeRepo, removedRepoKeys, restoreRepo } from './removed-repos.ts';

test('a removal is kept by repo key until the repo is opened again', () => {
  const key = `git:/tmp/removed-repos-test-${process.pid}/.git`;
  assert.equal(removedRepoKeys().has(key), false);
  removeRepo(key);
  assert.equal(removedRepoKeys().has(key), true);
  assert.equal(restoreRepo(key), true);
  assert.equal(removedRepoKeys().has(key), false);
  assert.equal(restoreRepo(key), false);
});
