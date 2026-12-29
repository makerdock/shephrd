import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { KILL_GUARD_JS, killVerdict, type Ancestor } from './kill-guard.ts';

// What runs above the hook in a box: Claude Code with the whole brief on its command line, its tmux wrapper, tmux.
const brief = 'Plan: 20x faster dashboard navigation. Restart next-server and next start, then run playwright.';
const above: Ancestor[] = [
  { pid: 410, comm: 'claude', args: `claude --dangerously-skip-permissions ${brief}` },
  { pid: 400, comm: 'sh', args: `sh -c claude --dangerously-skip-permissions "${brief}"; exec bash -l` },
  { pid: 300, comm: 'tmux: server', args: 'tmux new-session -d -s agent' },
];

describe('self-kill guard: killVerdict', () => {
  test('a pkill -f whose pattern is in the agent\'s own command line is refused, with the way out', () => {
    for (const command of ['pkill -f next-server', 'pkill -f "next start"', 'pkill -9 -f next-server || true', 'cd app && pkill -f "next start"; npm start', 'sudo pkill -f playwright', "pkill -f 'next.*server'", 'pkill -9f next-server']) {
      const why = killVerdict(command, above);
      assert.match(why ?? '', /would also match this agent's own process \(pid 410/, command);
      assert.match(why ?? '', /kill <pid>/);
    }
  });

  test('pgrep -f feeding a kill is the same thing; listing alone is fine', () => {
    assert.ok(killVerdict('pgrep -f next-server | xargs kill', above));
    assert.ok(killVerdict('kill $(pgrep -f "next start")', above));
    assert.equal(killVerdict('pgrep -af next-server', above), null);
    assert.equal(killVerdict('pgrep -f next-server | grep -v 410 | xargs kill', above), null);
  });

  test('killall and pkill by name refuse only the names of the agent\'s own processes', () => {
    assert.ok(killVerdict('killall claude', above));
    assert.ok(killVerdict('pkill claude', above));
    assert.ok(killVerdict('pkill tmux', above));
    assert.equal(killVerdict('killall next-server', above), null);
    assert.equal(killVerdict('pkill -x node', above), null);
  });

  test('legitimate kills pass: a pid, a pattern that is not in the agent\'s own line, a port', () => {
    for (const command of ['kill 12345', 'kill -9 12345 12346', 'pkill -f vite-dev-never-mentioned', 'pkill -f "ts-node-xyz"', 'lsof -ti:3001 | xargs kill', 'npm run dev']) {
      assert.equal(killVerdict(command, above), null, command);
    }
    assert.equal(killVerdict('kill 12345', above), null);
    assert.equal(killVerdict('pkill -f vite-dev-never-mentioned', above), null);
    assert.equal(killVerdict('pkill -f next-server', []), null, 'no ancestors known: nothing to protect');
  });
});

describe('self-kill guard: the hook script', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'kill-guard-')), 'kill-guard');
  writeFileSync(file, KILL_GUARD_JS, { mode: 0o755 });
  const hook = (command: string, tool = 'Bash') => {
    const r = spawnSync('node', [file], { input: JSON.stringify({ tool_name: tool, tool_input: { command } }), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? (JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput : null;
  };

  test('run as Claude Code runs it, a pkill -f that matches its parent (this test process) is denied', () => {
    // The hook's parent is this node process, whose command line names this file.
    const o = hook('pkill -f kill-guard.test');
    assert.equal(o?.permissionDecision, 'deny');
    assert.match(o?.permissionDecisionReason ?? '', /own process/);
  });

  test('other commands, kills of pids and unrelated patterns print nothing', () => {
    assert.equal(hook('kill 99999'), null);
    assert.equal(hook('pkill -f no-such-process-pattern-qzx'), null);
    assert.equal(hook('ls -la'), null);
    assert.equal(hook('pkill -f kill-guard.test', 'Read'), null);
  });
});
