import assert from 'node:assert/strict';
import os from 'node:os';
import { describe, it } from 'node:test';
import { DESTRUCTIVE_REFUSAL, runShellCommand } from './shell-rules.ts';

/**
 * `run_command`'s server-side enforcement (shell-rules.ts): on the acpx driver the harness's own shell is
 * policy-denied, so every command the orchestrator runs comes through here — the destructive list must refuse
 * before anything starts, ordinary commands run, and a runaway command dies at its timeout.
 */

describe('runShellCommand, the acpx shell enforcement', () => {
  it('refuses a destructive command before it starts', async () => {
    for (const command of ['git push --force origin main', 'git merge feat/x', 'gh pr merge 42', 'rm -rf /tmp/x', 'git branch -D feat/x']) {
      const r = await runShellCommand(os.tmpdir(), command);
      assert.equal(r.ok, false, command);
      assert.equal(r.exitCode, null, 'never started');
      assert.equal(r.output, DESTRUCTIVE_REFUSAL);
    }
  });

  it('runs an ordinary command and returns its output', async () => {
    const r = await runShellCommand(os.tmpdir(), 'echo hello && echo err >&2');
    assert.equal(r.ok, true);
    assert.equal(r.exitCode, 0);
    assert.match(r.output, /hello/);
    assert.match(r.output, /err/, 'stderr joins the output');
  });

  it('reports the exit code of a failing command', async () => {
    const r = await runShellCommand(os.tmpdir(), 'echo partial && exit 3');
    assert.equal(r.ok, false);
    assert.equal(r.exitCode, 3);
    assert.match(r.output, /partial/);
    assert.match(r.output, /exit code 3/);
  });

  it('kills a runaway command at its timeout', async () => {
    const r = await runShellCommand(os.tmpdir(), 'sleep 30', 1);
    assert.equal(r.ok, false);
    assert.match(r.output, /killed/);
  });
});
