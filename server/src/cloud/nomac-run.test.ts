import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { nomacFooter } from './nomac.ts';

const helper = path.resolve(import.meta.dirname, '../../../mac/scripts/nomac-run.sh');

/** A fake `nomac`: logs each call; `exec` exits with $EXEC_CODE; `pull` fails once `stop` has run, like a deleted Mac. */
function fixture() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'nomac-pull-'));
  const bin = path.join(root, 'bin');
  fs.mkdirSync(bin);
  fs.writeFileSync(
    path.join(bin, 'nomac'),
    `#!/bin/sh
echo "$1" >> "$LOG"
case "$1" in
  exec) exit "\${EXEC_CODE:-0}" ;;
  stop) touch "$LOG.stopped" ;;
  pull) [ -n "$PULL_FAIL" ] && exit 1; [ -e "$LOG.stopped" ] && { echo "the Mac is gone" >&2; exit 1; } ;;
esac
exit 0
`,
    { mode: 0o755 },
  );
  const repo = path.join(root, 'repo');
  fs.mkdirSync(repo);
  execFileSync('git', ['init', '-q'], { cwd: repo });
  fs.writeFileSync(path.join(repo, 'a.txt'), 'x');
  const log = path.join(root, 'log');
  const run = (args: string[], execCode = 0, extra: Record<string, string> = {}) => {
    const r = spawnSync('bash', [helper, ...args], { cwd: repo, encoding: 'utf8', env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, LOG: log, EXEC_CODE: String(execCode), ...extra } });
    return { ...r, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [] };
  };
  return { run };
}

describe('nomac-run.sh pulls the out dir before it stops the Mac (fake nomac)', () => {
  it('success: sync, exec, pull, then stop, and says where the files landed', () => {
    const r = fixture().run(['--stop', 'echo ok']);
    assert.equal(r.status, 0, r.stderr);
    assert.deepEqual(r.calls, ['sync', 'exec', 'pull', 'stop']);
    assert.match(r.stderr, /pulled nomac-out\/ from the Mac to .*\/repo\/nomac-out\//);
  });

  it('failure: the command\'s exit code is kept, the pull still happens, before the stop', () => {
    const r = fixture().run(['--stop', 'swift test'], 7);
    assert.equal(r.status, 7);
    assert.deepEqual(r.calls, ['sync', 'exec', 'pull', 'stop']);
    assert.match(r.stderr, /pulled nomac-out\//);
  });

  it('without --stop it pulls and leaves the Mac running (success and failure)', () => {
    for (const code of [0, 3]) {
      const r = fixture().run(['echo ok'], code);
      assert.equal(r.status, code);
      assert.deepEqual(r.calls, ['sync', 'exec', 'pull']);
    }
  });

  it('--out picks another dir; an absolute or escaping dir is refused before anything runs', () => {
    const f = fixture();
    const ok = f.run(['--out', 'shots', 'echo ok']);
    assert.match(ok.stderr, /pulled shots\//);
    for (const bad of ['/tmp/x', '../x']) {
      const r = fixture().run(['--out', bad, 'echo ok']);
      assert.equal(r.status, 64);
      assert.deepEqual(r.calls, []);
    }
  });

  it('a failed pull only warns: the command\'s code is kept and the Mac is still stopped', () => {
    const r = fixture().run(['--stop', 'echo ok'], 5, { PULL_FAIL: '1' });
    assert.equal(r.status, 5);
    assert.deepEqual(r.calls, ['sync', 'exec', 'pull', 'stop']);
    assert.match(r.stderr, /WARNING: could not pull nomac-out\//);
  });

  it('the brief and the docs say: put snapshots in the out dir, the helper pulls before stopping, never restart to fetch', () => {
    for (const where of ['box', 'local'] as const) {
      const t = nomacFooter(where);
      assert.match(t, /nomac-out/);
      assert.match(t, /pulls it/);
      assert.match(t, /NEVER `nomac stop` and start another Mac just to fetch files/);
    }
    const doc = fs.readFileSync(path.resolve(import.meta.dirname, '../../../docs/nomac.md'), 'utf8');
    assert.match(doc, /nomac-out/);
    assert.match(doc, /Never `nomac stop` and then start another Mac just to fetch files/);
  });
});
