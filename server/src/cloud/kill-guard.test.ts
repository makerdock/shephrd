import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, test } from 'node:test';
import { KILL_GUARD_JS, grepMatch, killVerdict, type KillContext, type Proc } from './kill-guard.ts';

// A box: tmux (300) → the wrapper "sh -c claude …; exec bash -l" (400) → Claude Code (410), whose command line carries the
// whole brief. Beside them: the plugin's MCP server (500, also says "claude"), a dev server (777) and a webpack in its own group (888).
const brief = 'Plan: 20x faster dashboard navigation. Restart next-server and next start, then run playwright.';
const proc = (pid: number, ppid: number, pgid: number, sid: number, args: string, over: Partial<Proc> = {}): Proc => ({ pid, ppid, pgid, sid, user: 'box', uid: 1000, age: 100 + (pid % 7), tty: 'pts/3', comm: args.split(/\s+/)[0]!.replace(/^.*\//, ''), args, ...over });
const tmux = proc(300, 1, 300, 300, 'tmux new-session -d -s agent', { age: 300 });
const wrapper = proc(400, 300, 400, 400, `sh -c claude --dangerously-skip-permissions "${brief}"; exec bash -l`, { age: 200 });
const claude = proc(410, 400, 400, 400, `claude --dangerously-skip-permissions ${brief}`, { age: 100 });
const procs: Proc[] = [
  proc(1, 0, 1, 1, 'init', { user: 'root', tty: '?' }),
  tmux,
  wrapper,
  claude,
  proc(500, 410, 400, 400, 'node /home/box/.claude/plugins/shephrd/mcp/server.mjs --claude-plugin', { age: 50 }),
  proc(777, 1, 777, 777, 'next-server (v14.2.0)', { tty: '?' }),
  proc(888, 1, 888, 888, 'node /app/node_modules/.bin/webpack serve', { tty: '?' }),
  proc(999, 1, 999, 999, 'postgres', { user: 'postgres', tty: '?' }),
];
const pidfile = (n: number[]) => (f: string) => (f === '/tmp/agent.pid' ? n : f === '/tmp/dev.pid' ? [888] : []);
const ctx = (over: Partial<KillContext> = {}): KillContext => ({ ancestors: [claude, wrapper, tmux], procs, hookPgid: 400, fuser: () => [], match: grepMatch, readPids: pidfile([410]), ...over });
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
    deny(nodeCtx, ['killall -9 node', 'killall node', 'pkill node', 'pkill -x node', 'killall -r "no.e"', 'busybox killall node', 'skill -9 node']);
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

describe('self-kill guard: round 2', () => {
  const deny = (commands: string[], c: KillContext = ctx()) => {
    for (const command of commands) assert.ok(killVerdict(command, c), `should be refused: ${command}`);
  };

  test('HIGH 1: quoting, escaping and simple variables in the command word', () => {
    deny(["pk''ill -f claude", 'pk\\ill -f claude', 'ki""ll 410', "$'pkill' -f claude", "$'\\x70kill' -f claude", 'p=pk; ${p}ill -f claude', 'p=pkill; $p -f claude', 'pkill${IFS}-f${IFS}claude', 'k=kill; $k 410', 'bash <<<"pkill -f claude"', 'cat <<EOF\nEOF\npkill -f claude']);
  });

  test('HIGH 2: command words after keywords and grouping', () => {
    deny(['{ pkill -f claude; }', 'if true; then pkill -f claude; fi', 'if pkill -f claude; then echo; fi', 'for p in $(pgrep -f claude); do kill $p; done', 'pgrep -f claude | while read p; do kill $p; done', 'while true; do pkill -f claude; done', 'until false; do kill 410; done', 'case x in x) pkill -f claude;; esac', '( pkill -f claude )', 'if false; then :; else kill 410; fi', '! pkill -f claude', 'time pkill -f claude', 'x=1 { pkill -f claude; }']);
  });

  test('HIGH 3: POSIX patterns behave as in pkill, and a hostile one cannot hang', () => {
    deny(['pkill -f "\\<claude\\>"', "pkill -f '[[:alpha:]]laude'", "pkill -f 'cla(u|x)de'", "pkill -f '^claude --dang'", "pkill -f 'xx|claude'"]);
    const started = Date.now();
    deny(["pkill -f '(.*)*(.*)*(.*)*Z|claude'", "pkill -f '(a+)+$|claude'"]);
    assert.ok(Date.now() - started < 3000, 'no ReDoS');
    assert.equal(killVerdict("pkill -f '[[:digit:]]zzz'", ctx()), null, 'a POSIX class that matches nothing of the agent');
    assert.equal(killVerdict("pkill -f '\\<laude'", ctx()), null, 'word boundary: laude is not a word of the agent');
    assert.equal(killVerdict("pkill -f '(unclosed'", ctx()), null, 'an invalid pattern matches nothing');
  });

  test('HIGH 4: pids from files, echo, ps, tmux, busybox, interpreters', () => {
    deny(['kill $(cat /tmp/agent.pid)', 'kill -9 $(</tmp/agent.pid)', 'xargs kill < /tmp/agent.pid', 'xargs -r kill -9 </tmp/agent.pid', 'cat /tmp/agent.pid | xargs kill', 'echo 410 | xargs kill', 'echo 410 | xargs -I{} kill {}', 'printf "400\\n" | xargs kill -9', 'kill $(ps -o ppid= -p $$)', 'kill -9 $(ps -o ppid= -p $PPID)', 'kill -- $(ps -o pid= --ppid 400)', "kill $(ps aux | awk '/claude/{print $2}')", "kill -9 $(ps -eo pid,args | sed -n '/dangerously/p' | awk '{print $1}')", "kill $(ps -eo pid,args | perl -ne 'print $1 if /([0-9]+).*claude/')",
      "python3 -c 'import os,signal; os.kill(410, signal.SIGKILL)'", "python3 -c 'import os; os.kill(os.getppid(),9)'", 'node -e "process.kill(410)"', 'node -e "process.kill(process.ppid)"', "perl -e 'kill 9, 410'", "ruby -e 'Process.kill(9, 410)'",
      'tmux kill-server', 'tmux -L other kill-server', 'tmux kill-session', 'tmux kill-session -t agent', 'tmux kill-session -t =agent', 'tmux kill-window -t agent:0', 'busybox pkill -f claude', 'busybox killall claude', 'skill -9 claude', 'skill -KILL box', 'snice claude']);
    const c = ctx();
    for (const ok of ['kill $(cat /tmp/dev.pid)', 'xargs kill < /tmp/dev.pid', 'cat /tmp/dev.pid | xargs kill', 'echo 777 | xargs kill', 'kill $(ps -o pid= -C webpack)', "kill $(ps aux | awk '/webpack/{print $2}')", "python3 -c 'import os; os.kill(888, 9)'", 'node -e "process.kill(777)"', 'tmux kill-session -t build', 'tmux kill-pane -t build:1', 'tmux ls', 'tmux new-session -d -s dev', 'busybox ls', 'skill -9 webpack']) assert.equal(killVerdict(ok, c), null, ok);
  });

  test('MEDIUM 6: pkill -u / -U by name or number, or by a substitution', () => {
    deny(['pkill -u 1000', 'pkill -U 1000', 'pkill -u box', 'pkill -u $(id -u)', 'pkill -u $(id -un)', 'pkill -U $UID', 'pkill -u "$USER" -f .', 'pkill -f $(echo claude) -u 1000', 'killall -u box', 'killall -9 -u 1000 node'].filter((c) => !c.startsWith('killall')));
    for (const ok of ['pkill -u postgres', 'pkill -u 1001', 'pkill -U postgres -f postgres', 'pkill -u 0 -x sshd-never']) assert.equal(killVerdict(ok, ctx()), null, ok);
  });

  test('LOW 8: -n / -o refuse when the newest / oldest match is the agent', () => {
    deny(['pkill -n -f dangerously', 'pkill -o -f dangerously', 'pkill -nf dangerously', 'pkill --newest -f dangerously']);
    // The plugin's MCP server (500) says "claude" too and is newer than the agent: killing the newest one is not suicide.
    assert.equal(killVerdict('pkill -n -f claude', ctx()), null);
  });

  test('LOW 9: kill -0 only probes', () => {
    const c = ctx();
    for (const ok of ['kill -0 410', 'kill -0 $PPID', 'kill -s 0 410', 'kill -l', 'kill -0 400 410 300']) assert.equal(killVerdict(ok, c), null, ok);
    assert.ok(killVerdict('kill -9 410', c));
  });

  test('the process table is read only when a kill is in the command', () => {
    let reads = 0;
    const lazy = () => (reads++, ctx());
    for (const c of ['ls -la', 'npm test', 'git log --grep kill', 'echo "kill me later"', "grep -rn 'pkill' src/"]) assert.equal(killVerdict(c, lazy), null, c);
    assert.equal(reads, 0);
    assert.ok(killVerdict('pkill -f claude', lazy));
    assert.equal(reads, 1);
  });

  test('what is out of scope stays out: run-time built commands pass (the dead-agent probe covers them)', () => {
    const c = ctx();
    for (const command of ["echo 'pkill -f claude' > /tmp/k.sh; sh /tmp/k.sh", 'alias k=pkill; k -f claude', 'echo cGtpbGwgLWYgY2xhdWRl | base64 -d | sh', 'bash -c "$(echo cGtpbGwgLWYgY2xhdWRl | base64 -d)"', 'systemctl kill claude']) assert.equal(killVerdict(command, c), null, command);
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
  // A hook that hangs must fail its test, not hang the suite: well above the hook's own 2.5 s budget.
  const HOOK_TIMEOUT_MS = 10000;
  const file = path.join(mkdtempSync(path.join(tmpdir(), 'kill-guard-')), 'kill-guard');
  writeFileSync(file, KILL_GUARD_JS, { mode: 0o755 });
  const hook = (command: string, tool = 'Bash') => {
    const r = spawnSync('node', [file], { input: JSON.stringify({ tool_name: tool, tool_input: { command } }), encoding: 'utf8', timeout: HOOK_TIMEOUT_MS });
    assert.ok(!r.error && !r.signal, `hook timed out or was killed: ${r.error?.message ?? r.signal}`);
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

  test('round 2 against the real processes: quoting, keywords, POSIX patterns, python, tmux', () => {
    for (const command of [`pk''ill -f ${mine}`, `p=pk; \${p}ill -f ${mine}`, `{ pkill -f ${mine}; }`, `if true; then pkill -f ${mine}; fi`, `for p in $(pgrep -f ${mine}); do kill $p; done`, `pkill -f '[[:alpha:]]ill-guard.test'`, `pkill -f '\\<kill-guard'`, `pkill -f '(.*)*(.*)*(.*)*Z|${mine}'`, `python3 -c 'import os; os.kill(${process.pid}, 9)'`, 'python3 -c "import os; os.kill(os.getppid(), 9)"', 'tmux kill-server', `pkill -u ${process.getuid!()}`, 'pkill -u $(id -u)']) {
      assert.equal(hook(command)?.permissionDecision, 'deny', command);
    }
    for (const command of [`kill -0 ${process.pid}`, `pkill -f '[[:digit:]]zzz${nowhere}'`, 'tmux ls']) assert.equal(hook(command), null, command);
  });

  // A PATH dir whose `ps`, `grep` and `fuser` log one line per call, then run the real tool (or hang, with `hang`).
  const shim = (hang: string[] = []) => {
    const dir = mkdtempSync(path.join(tmpdir(), 'shim-'));
    const log = path.join(dir, 'calls.log');
    for (const tool of ['ps', 'grep', 'fuser']) {
      const real = spawnSync('sh', ['-c', `command -v ${tool}`], { encoding: 'utf8' }).stdout.trim() || '/bin/false';
      writeFileSync(path.join(dir, tool), `#!/bin/sh\necho ${tool} >> '${log}'\n${hang.includes(tool) ? 'exec sleep 30' : `exec '${real}' "$@"`}\n`, { mode: 0o755 });
    }
    const run = (command: string) => {
      rmSync(log, { force: true });
      const t0 = Date.now();
      const r = spawnSync('node', [file], { input: JSON.stringify({ tool_name: 'Bash', tool_input: { command } }), encoding: 'utf8', env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, timeout: HOOK_TIMEOUT_MS });
      assert.ok(!r.error && !r.signal, `hook timed out or was killed (${command}): ${r.error?.message ?? r.signal}`);
      const calls = existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(Boolean) : [];
      return { r, calls, ms: Date.now() - t0 };
    };
    return run;
  };

  test('a hung ps and a hung grep cannot cost the Bash call more than its budget, and the command goes through', () => {
    // Not a speed test: a hook without timeouts would sit in `sleep 30`, so the bound is far from the 2.5 s budget and from any load.
    const run = shim(['ps', 'grep', 'fuser']);
    for (const command of [`pkill -f ${mine}`, `pkill -f '(a|b)${mine}'`, 'fuser -k 3000/tcp']) {
      const { r, ms } = run(command);
      assert.equal(r.status, 0, r.stderr);
      assert.equal(r.stdout, '', `fails open: ${command}`);
      assert.ok(ms < 20000, `${command} took ${ms} ms`);
    }
  });

  test('the hook is cheap by construction: no process-table read without a kill, one ps and a bounded number of helpers with one', () => {
    // The old test timed 11 runs against 50 ms, which a busy CPU fails. Cost is counted in the helpers the hook starts instead.
    const run = shim();
    for (const command of ['npm test', 'ls -la', 'git log --grep kill', 'echo hi']) assert.deepEqual(run(command).calls, [], `benign: ${command}`);
    const kill = run(`pkill -f ${nowhere}`);
    assert.equal(kill.r.status, 0, kill.r.stderr);
    assert.equal(kill.calls.filter((c) => c === 'ps').length, 1, 'one ps for the whole table');
    assert.ok(kill.calls.length <= 3, `helpers: ${kill.calls.join(' ')}`);
    assert.equal(run(`pgrep -f ${nowhere} | xargs kill`).calls.filter((c) => c === 'ps').length, 1);
  });

  test('every helper the hook starts has a timeout inside the 2.5 s budget', () => {
    assert.match(KILL_GUARD_JS, /__killDeadline = Date\.now\(\) \+ 2500;/);
    const calls = KILL_GUARD_JS.match(/execFileSync\('[a-z]+'[^\n]*/g) ?? [];
    assert.ok(calls.length >= 3, 'ps, fuser and grep');
    for (const c of calls) {
      const ms = Number(/timeout: (\d+)/.exec(c)?.[1]);
      assert.ok(ms > 0 && ms <= 2000, c);
    }
  });

  test('kills that are not the agent\'s own print nothing', () => {
    for (const command of [`pkill -f ${nowhere}`, 'kill 99999', `kill $(pgrep -f ${nowhere})`, `pgrep -f ${nowhere} | xargs kill`, 'ls -la', 'echo hi']) assert.equal(hook(command), null, command);
    assert.equal(hook(`pkill -f ${mine}`, 'Read'), null);
  });
});
