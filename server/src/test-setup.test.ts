import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

// Runs under the `--import ./src/test-setup.ts` preload (`npm test`): the box's Shephrd identity never reaches a test,
// so a hook or MCP server it spawns can't write to the real outbox.
test('tests run with no inherited SHEPHRD_* identity and their own home', () => {
  const left = Object.keys(process.env).filter((k) => k.startsWith('SHEPHRD_') && k !== 'SHEPHRD_DATA_DIR');
  assert.deepEqual(left, []);
  assert.match(path.basename(os.homedir()), /^shephrd-test-home-/);
});
