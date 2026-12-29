/**
 * Self-kill guard, the box side: a Session's agent must not be able to `pkill -f next-server` and take itself out.
 *
 * Why it happens: Claude Code is started as `claude --dangerously-skip-permissions "<the whole brief>"`, so its command
 * line carries every word of the brief ("next-server", "vite", "playwright", …). `pkill -f <word>` (and `pgrep -f <word>
 * | xargs kill`) matches that command line, kills the agent and its tmux wrapper, and the Session is left with a dead
 * agent in a live box (`agent-live.ts` finds that afterwards; this stops it happening).
 *
 * How: a `PreToolUse` hook for Bash (`~/.shephrd/kill-guard`, registered by prework.ts beside the relay guard). It reads
 * the command, finds the pattern-matching kills in it (`pkill`, `killall`, `pgrep` feeding a kill), and checks that
 * pattern against what is really running above the hook: its own ancestors (Claude Code, the tmux wrapper, tmux). If
 * the pattern matches one of them the command is denied, with the pids to kill instead. A pattern that matches nothing
 * of the agent's own passes, and so does `kill <pid>`, so a dev server is still easy to stop.
 *
 * Why a hook and not a distinct process name or cgroup: the name or cgroup of the agent would still be matched by
 * `pkill -f` (its command line is what matches), so the only real fixes are to keep the brief off the command line
 * (changes what the first message is and how its delivery is confirmed) or to isolate the agent in its own cgroup/PID
 * namespace (the box template has neither). The hook costs nothing at launch and says why it refused.
 *
 * Not caught: a kill that is built up indirectly (`xargs kill` fed from `ps | grep`, a script file that runs `pkill`),
 * or an agent that disables the hook. The probe in `agent-live.ts` covers those: the death shows as `dead`, not
 * `working`, and the Session can be reopened or closed.
 */

/** The tools the hook is registered for. */
export const KILL_GUARD_MATCHER = 'Bash';

export interface Ancestor {
  pid: number;
  comm: string;
  args: string;
}

/**
 * Pure: the reason `command` is refused, or null. `ancestors`: the processes above the hook (the agent among them).
 * The hook script is this function in plain JS, so it uses nothing from outside itself.
 */
export function killVerdict(command: string, ancestors: Ancestor[]): string | null {
  const unquote = (t: string) => t.replace(/^(['"])(.*)\1$/, '$2');
  const words = (seg: string) => (seg.match(/'[^']*'|"[^"]*"|\S+/g) ?? []).map(unquote);
  const test = (pattern: string, text: string) => {
    try {
      return new RegExp(pattern).test(text);
    } catch {
      return text.includes(pattern);
    }
  };
  const VALUE_FLAGS = new Set(['-u', '-U', '-g', '-G', '-P', '-s', '-t', '-T', '-c', '-F', '-n', '-o', '-O', '-d', '-L', '-A', '--signal', '--euid', '--uid', '--pgroup', '--group', '--session', '--terminal', '--parent', '--ns', '--nslist', '--delimiter']);
  // What the same command does with the pids: a kill after a pgrep.
  const kills = /(^|[\s;&|(`$])(xargs\s+(-\S+\s+)*)?(kill|pkill|killall)(\s|$)/.test(command);
  const spared = /\bgrep\s+(-\w*\s+)*-\w*v|\bgrep\s+--invert/.test(command);
  const out: string[] = [];
  for (const seg of command.split(/&&|\|\||[;|\n`]|\$\(/)) {
    const w = words(seg);
    let i = 0;
    while (i < w.length && (/^\w+=/.test(w[i]!) || ['sudo', 'env', 'nohup', 'setsid', 'exec', 'time', 'timeout', 'command', 'xargs'].includes(w[i]!))) i++;
    const cmd = (w[i] ?? '').replace(/^.*\//, '');
    if (cmd !== 'pkill' && cmd !== 'killall' && cmd !== 'pgrep') continue;
    if (cmd === 'pgrep' && (!kills || spared)) continue;
    const rest = w.slice(i + 1);
    const flags: string[] = [];
    const args: string[] = [];
    for (let k = 0; k < rest.length; k++) {
      const t = rest[k]!;
      if (t.startsWith('--')) flags.push(t);
      else if (t.startsWith('-') && t.length > 1) {
        flags.push(t);
        if (VALUE_FLAGS.has(t)) k++;
      } else args.push(t);
    }
    const short = flags.filter((f) => !f.startsWith('--')).join('').replace(/-/g, '');
    const full = cmd !== 'killall' && (short.includes('f') || flags.includes('--full'));
    const exact = short.includes('x') || flags.includes('--exact');
    // `killall NAME…` takes names (regexes with -r); `pkill`/`pgrep PATTERN` takes one pattern.
    const patterns = cmd === 'killall' ? args : args.slice(0, 1);
    for (const p of patterns) {
      for (const a of ancestors) {
        const text = full ? a.args : a.comm.slice(0, 15);
        const hit = exact || (cmd === 'killall' && !short.includes('r')) ? text === p || (!full && a.comm === p) : test(p, text);
        if (hit) {
          out.push(`\`${cmd}${full ? ' -f' : ''} ${p}\` would also match this agent's own process (pid ${a.pid}: ${a.args.slice(0, 60).replace(/\s+/g, ' ')}…) and kill it`);
          break;
        }
      }
    }
  }
  if (!out.length) return null;
  const own = ancestors.map((a) => a.pid).join(', ');
  return `${out[0]}. Not run. Find the pids first (\`pgrep -af <pattern>\` or \`ss -ltnp\` for a port), leave out your own (${own}), and \`kill <pid>\` those. A kill of specific pids is allowed.`;
}

/** The hook as a node script (`~/.shephrd/kill-guard`): reads the hook JSON on stdin, prints a deny decision or nothing. */
export const KILL_GUARD_JS = `#!/usr/bin/env node
const { execFileSync } = require('child_process');
${killVerdict.toString()}
// The processes above this hook (Claude Code, its tmux wrapper, tmux), found with ps. A failed read means no ancestors: pass.
function ancestors() {
  const out = [];
  let pid = process.ppid;
  for (let n = 0; pid > 1 && n < 20; n++) {
    let line = '';
    try { line = execFileSync('ps', ['-o', 'ppid=', '-o', 'comm=', '-o', 'args=', '-p', String(pid)], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).replace(/\\n$/, ''); } catch { break; }
    const m = /^\\s*(\\d+)\\s+(\\S+)\\s+(.*)$/.exec(line);
    if (!m) break;
    out.push({ pid, comm: m[2].replace(/^.*\\//, ''), args: m[3] });
    pid = Number(m[1]);
  }
  return out;
}
let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  let d = {};
  try { d = JSON.parse(raw); } catch {}
  const command = d.tool_name === 'Bash' && d.tool_input ? String(d.tool_input.command || '') : '';
  if (!/\\b(pkill|killall|pgrep)\\b/.test(command)) return;
  let why = null;
  try { why = killVerdict(command, ancestors()); } catch {}
  if (why) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } }));
});
`;
