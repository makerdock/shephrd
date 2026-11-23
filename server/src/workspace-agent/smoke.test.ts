// Proves the server test runner (`npm test`): node:test on raw .ts, with a throwaway data dir.
// R02 adds the real reminder tests next to this file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { config } from '../config.ts';

test('tests run against a temp data dir, never ~/.shephrd', () => {
  // store/db.ts opens <dataDir>/shephrd.db at import time, so this must hold before any test imports it.
  assert.ok(process.env.SHEPHRD_DATA_DIR, 'npm test must set SHEPHRD_DATA_DIR');
  assert.equal(config.dataDir, process.env.SHEPHRD_DATA_DIR);
  assert.notEqual(path.resolve(config.dataDir), path.join(os.homedir(), '.shephrd'));
});
