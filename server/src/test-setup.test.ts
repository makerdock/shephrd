import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Runs under the `--import ./src/test-setup.ts` preload (`npm test`): the box's Shephrd identity never reaches a test,
// so a hook or MCP server it spawns can't write to the real outbox.
test('tests run with no inherited SHEPHRD_* identity and their own home', () => {
  // Set by test-setup itself: no test deletes from the real /tmp.
  assert.equal(process.env.SHEPHRD_SCRATCH_CLEANUP, '0');
  const left = Object.keys(process.env).filter((k) => k.startsWith('SHEPHRD_') && k !== 'SHEPHRD_DATA_DIR' && k !== 'SHEPHRD_SCRATCH_CLEANUP');
  assert.deepEqual(left, []);
  assert.equal(os.homedir(), path.join(os.tmpdir(), 'home'));
  assert.match(path.basename(os.tmpdir()), /^sht-/);
  // Its own data dir, so no other parallel file's cards or requests are in its db.
  assert.equal(process.env.SHEPHRD_DATA_DIR, path.join(os.tmpdir(), 'data'));
});

test('what a test file leaves in the temp folder goes with its process, whatever its exit code', () => {
  for (const code of [0, 3]) {
    const r = spawnSync(process.execPath, ['--import', path.join(import.meta.dirname, 'test-setup.ts'), '-e', `fs.mkdtempSync(os.tmpdir() + '/left-'); console.log(os.tmpdir()); process.exitCode = ${code}`], { encoding: 'utf8' });
    assert.equal(r.status, code, r.stderr);
    const dir = r.stdout.trim();
    assert.equal(path.dirname(dir), os.tmpdir());
    assert.ok(!fs.existsSync(dir));
  }
});

test('with-data-dir.ts gives the command a data folder, passes arguments and the exit code through, and deletes the folder', () => {
  const run = (...cmd: string[]) => spawnSync(process.execPath, [path.join(import.meta.dirname, '../scripts/with-data-dir.ts'), ...cmd], { encoding: 'utf8' });
  const r = run('sh', '-c', 'echo x > "$SHEPHRD_DATA_DIR/f"; echo "$SHEPHRD_DATA_DIR" "$@"; exit 7', 'sh', 'a b');
  assert.equal(r.status, 7, r.stderr);
  const [, dir, args] = /^(\S+) (.*)\n$/.exec(r.stdout)!;
  assert.equal(args, 'a b');
  assert.equal(path.dirname(dir!), os.tmpdir());
  assert.ok(!fs.existsSync(dir!));
  assert.equal(run('sh', '-c', 'kill -TERM $$').status, 143);
  assert.equal(run('/no/such/command').status, 127);
});
