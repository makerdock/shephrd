import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { KILL_GUARD_JS, killVerdict, type KillContext, type Proc } from './kill-guard.ts';

// A box: tmux (300) → the wrapper "sh -c claude …; exec bash -l" (400) → Claude Code (410), whose command line carries the
// whole brief. Beside them: the plugin's MCP server (500, also says "claude"), a dev server (777) and a webpack in its own group (888).
const brief = 'Plan: 20x faster dashboard navigation. Restart next-server and next start, then run playwright.';
const proc = (pid: number, ppid: number, pgid: number, sid: number, args: string, over: Partial<Proc> = {}): Proc => ({ pid, ppid, pgid, sid, user: 'box', tty: 'pts/3', comm: args.split(/\s+/)[0]!.replace(/^.*\//, ''), args, ...over });
const tmux = proc(300, 1, 300, 300, 'tmux new-session -d -s agent');
const wrapper = proc(400, 300, 400, 400, `sh -c claude --dangerously-skip-permissions "${brief}"; exec bash -l`);
const claude = proc(410, 400, 400, 400, `claude --dangerously-skip-permissions ${brief}`);
const procs: Proc[] = [
  proc(1, 0, 1, 1, 'init', { user: 'root', tty: '?' }),
  tmux,
  wrapper,
  claude,
  proc(500, 410, 400, 400, 'node /home/box/.claude/plugins/shephrd/mcp/server.mjs --claude-plugin'),
  proc(777, 1, 777, 777, 'next-server (v14.2.0)', { tty: '?' }),
  proc(888, 1, 888, 888, 'node /app/node_modules/.bin/webpack serve', { tty: '?' }),
  proc(999, 1, 999, 999, 'postgres', { user: 'postgres', tty: '?' }),
];
const ctx = (over: Partial<KillContext> = {}): KillContext => ({ ancestors: [claude, wrapper, tmux], procs, hookPgid: 400, fuser: () => [], ...over });
// The same box where Claude Code runs as `node …/claude-code/cli.js`: its process name is "node".
const nodeClaude = proc(410, 400, 400, 400, `node /usr/lib/node_modules/@anthropic-ai/claude-code/cli.js ${brief}`);
const nodeCtx = ctx({ ancestors: [nodeClaude, wrapper, tmux], procs: procs.map((p) => (p.pid === 410 ? nodeClaude : p)) });

describe('self-kill guard: what is refused', () => {
  const deny = (c: KillContext, commands: string[]) => {
    for (const command of commands) {
      const why = killVerdict(command, c);
      assert.ok(why, `should be refused: ${command}`);
      assert.match(why, /Not run\./);
    }
  };

  test('pkill and killall of a pattern in the agent\'s own command line', () => {
    deny(ctx(), ['pkill -f next-server', 'pkill -f "next start"', 'pkill -9 -f claude', 'pkill -fe claude', 'pkill --full claude', 'pkill -9f claude', 'pkill -KILL -f claude', 'pkill -f -9 claude', 'pkill -e -f claude', 'pkill -f claude -9', "pkill -f 'next.*server'", 'sudo pkill -f claude', 'pkill -i -f CLAUDE', 'pkill claude', 'pkill -x claude', 'killall claude', 'killall -9 claude', 'killall -r "cla.*"', 'killall -s KILL -r claude', 'pkill tmux']);
    deny(nodeCtx, ['killall -9 node', 'killall node', 'pkill node', 'pkill -x node', 'killall -r "no.e"']);
  });

  test('quoted, escaped and bracketed patterns are read as the shell reads them', () => {
    deny(ctx(), ["pkill -f 'clau''de'", 'pkill -f cla\\ude', 'pkill -f "[c]laude"', "pkill -f 'cla'ude", 'pkill -f "cla""ude"', 'pkill -f \\claude']);
  });

  test('pgrep feeding a kill: substitutions, backticks and xargs', () => {
    deny(ctx(), ['kill $(pgrep -f claude)', 'kill -9 $(pgrep -f claude)', 'kill -9 `pgrep -f claude`', 'kill "$(pgrep -f claude)"', 'kill -s KILL $(pgrep -f next-server)', 'pgrep -f claude | xargs kill', 'pgrep claude | xargs -r kill -9', 'pgrep -f next-server | xargs -r -n1 kill -TERM', 'pgrep -f claude | sudo xargs kill', 'kill $(pidof claude)', 'pidof claude | xargs kill', 'ps aux | grep claude | awk \'{print $2}\' | xargs kill', 'ps -ef | grep -e next-server | xargs kill -9']);
  });

  test('wrappers and chains', () => {
    deny(ctx(), ['sh -c "pkill -f claude"', "bash -lc 'pkill -f claude'", 'bash -c "kill $(pgrep -f claude)"', 'sh -c \'sh -c "pkill -f claude"\'', 'eval "pkill -f claude"', 'timeout 5 pkill -f claude', 'nohup pkill -f claude &', 'cd app; pkill -f claude', 'npm run build && pkill -f claude', 'false || pkill -f claude', 'echo a\npkill -f claude', 'FOO=1 pkill -f claude', '(pkill -f claude)', 'sh -c "pgrep -f claude" | xargs kill']);
  });

  test('pids, process groups and selectors that reach the agent', () => {
    deny(ctx(), ['kill 410', 'kill -9 410', 'kill -9 777 410', 'kill 400', 'kill 300', 'kill $PPID', 'kill -9 ${PPID}', 'kill 0', 'kill -9 0', 'kill -- -400', 'kill -9 -400', 'kill -s KILL -- -400', 'kill -9 -1', 'kill -- -1', 'pkill -P 400', 'pkill -P 300,999', 'pkill -g 400', 'pkill -s 300', 'pkill -t pts/3', 'pkill -u box', 'pkill -U box -f .', 'pkill -9 -u $USER', 'pkill -v postgres']);
  });

  test('fuser -k on something the agent holds', () => {
    deny(ctx({ fuser: () => [410] }), ['fuser -k 3000/tcp', 'fuser -k -9 /dev/pts/3', 'fuser -9k 3000/tcp']);
  });

  test('the reason names the pids to leave out and the way out', () => {
    const why = killVerdict('pkill -f claude', ctx())!;
    assert.match(why, /pid 410/);
    assert.match(why, /leave out your own \(410, 400, 300\)/);
    assert.match(why, /kill <pid>/);
  });
});

describe('self-kill guard: what still works', () => {
  test('kills of unrelated pids, groups, names, patterns and ports', () => {
    const c = ctx({ fuser: () => [888] });
    for (const command of [
      'kill 777', 'kill -9 777 888', 'kill -TERM 888', 'kill -s KILL 999', 'kill -- -888', 'kill -9 -888', 'kill 12345', 'kill -l',
      'pkill -f webpack', 'pkill -9 -f "webpack serve"', 'pkill -f \'[w]ebpack\'', 'pkill webpack', 'pkill -P 888', 'pkill -g 888', 'pkill -u postgres', 'pkill -U postgres -f postgres', 'killall -9 webpack', 'killall postgres', 'killall -r "^post"', 'killall -9 -u postgres',
      'kill $(pgrep -f webpack)', 'kill -9 `pgrep -f webpack`', 'pgrep -f webpack | xargs kill', 'pgrep -f webpack | xargs -r kill -9', 'kill $(lsof -ti:3001)', 'lsof -ti:3001 | xargs kill', 'ps aux | grep webpack | grep -v grep | awk \'{print $2}\' | xargs kill', 'fuser -k 3001/tcp', 'sh -c "pkill -f webpack"', 'bash -lc "kill $(pgrep -f webpack)"', 'cd app && pkill -f webpack; npm run dev',
      'pgrep -f claude', 'pgrep -af next-server', 'pidof claude', 'ps aux | grep claude', 'echo "pkill -f claude is how you break it"', 'npm run dev', 'ls -la', 'grep -r claude src',
    ]) assert.equal(killVerdict(command, c), null, command);
  });

  test('a listing that spares the agent is allowed to feed a kill', () => {
    assert.equal(killVerdict('pgrep -f next-server | grep -v claude | xargs kill', ctx()), null);
    assert.ok(killVerdict('pgrep -f next-server | grep -v webpack | xargs kill', ctx()));
  });

  test('nothing known above the hook: nothing to protect', () => {
    assert.equal(killVerdict('pkill -f claude', { ancestors: [] }), null);
  });
});

describe('self-kill guard: the hook script, run for real', () => {
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'kill-guard-')), 'kill-guard');
  writeFileSync(file, KILL_GUARD_JS, { mode: 0o755 });
  const hook = (command: string, tool = 'Bash') => {
    const r = spawnSync('node', [file], { input: JSON.stringify({ tool_name: tool, tool_input: { command } }), encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout ? (JSON.parse(r.stdout) as { hookSpecificOutput: { permissionDecision: string; permissionDecisionReason: string } }).hookSpecificOutput : null;
  };
  // The hook's parent is this node process, whose command line names this file.
  const mine = 'kill-guard.test';
  const pgid = Number(spawnSync('ps', ['-o', 'pgid=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout.trim());
  const nowhere = `no-such-${'process'}-pattern-qzx`;

  test('what refuses in the table refuses against the real processes above it', () => {
    for (const command of [`pkill -f ${mine}`, `kill $(pgrep -f ${mine})`, `pgrep -f ${mine} | xargs kill`, `sh -c "pkill -f ${mine}"`, `pkill -f '${mine.slice(0, 5)}''${mine.slice(5)}'`, 'kill $PPID', `kill ${process.pid}`, `pkill -P ${process.ppid}`, `pkill -g ${pgid}`, `kill -- -${pgid}`]) {
      const o = hook(command);
      assert.equal(o?.permissionDecision, 'deny', command);
      assert.match(o?.permissionDecisionReason ?? '', /Not run\./);
    }
  });

  test('kills that are not the agent\'s own print nothing', () => {
    for (const command of [`pkill -f ${nowhere}`, 'kill 99999', `kill $(pgrep -f ${nowhere})`, `pgrep -f ${nowhere} | xargs kill`, 'ls -la', 'echo hi']) assert.equal(hook(command), null, command);
    assert.equal(hook(`pkill -f ${mine}`, 'Read'), null);
  });
});
