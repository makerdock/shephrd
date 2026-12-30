/**
 * Self-kill guard, the box side: a Session's agent must not be able to `pkill -f next-server` and take itself out.
 *
 * Why it happens: Claude Code is started as `claude --dangerously-skip-permissions "<the whole brief>"`, so its command
 * line carries every word of the brief ("next-server", "vite", "playwright", …). `pkill -f <word>` (and `pgrep -f <word>
 * | xargs kill`) matches that command line, kills the agent and its tmux wrapper, and the Session is left with a dead
 * agent in a live box (`agent-live.ts` finds that afterwards; this stops it happening).
 *
 * How: a `PreToolUse` hook for Bash (`~/.shephrd/kill-guard`, registered by prework.ts beside the relay guard). It does
 * not trust the text of the command. It reads the command with a small shell tokenizer (quotes, escapes, `$( )`,
 * backticks, `sh -c` / `bash -lc` / `eval` wrappers, `;` `&&` `||` `|`), finds every kill in it (`kill`, `pkill`, `killall`,
 * `pgrep`/`pidof`/`fuser`/`lsof` feeding one, `grep` in a kill pipeline) and then *resolves its targets against the real
 * process table* (`ps -e`): the same selection `pkill` would make (pattern against name or command line, `-f -x -i -v`,
 * `-P -g -s -t -u`), a `kill` of a pid, of a process group (`kill 0`, `kill -- -<pgid>`, `kill -1`), or `fuser -k` of
 * a port. If any target is the agent or one of its ancestors (Claude Code, its tmux wrapper, tmux) the command is denied,
 * with the pids to leave out. Targets that are not the agent's own pass, so a dev server is still easy to stop.
 *
 * Why a hook and not a distinct process name or cgroup: the name or cgroup of the agent would still be matched by
 * `pkill -f` (its command line is what matches), so the only real fixes are to keep the brief off the command line
 * (changes what the first message is and how its delivery is confirmed) or to isolate the agent in its own cgroup/PID
 * namespace (the box template has neither). The hook costs nothing at launch and says why it refused.
 *
 * Not caught: a kill built up where the text does not show it (a script file that runs `pkill`, a variable holding the
 * pattern, `awk` filtering a `ps` listing), or an agent that disables the hook. The probe in `agent-live.ts` covers those: the death shows as `dead`, not
 * `working`, and the Session can be reopened or closed.
 */

/** The tools the hook is registered for. */
export const KILL_GUARD_MATCHER = 'Bash';

export interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  sid: number;
  user: string;
  tty: string;
  /** The executable's name (what `pkill` without `-f` matches). */
  comm: string;
  args: string;
}

export interface KillContext {
  /** The processes above the hook: Claude Code, its tmux wrapper, tmux. Their death is the Session's. */
  ancestors: Proc[];
  /** The whole process table (`ancestors` when absent). */
  procs?: Proc[];
  /** The hook's own process group, for `kill 0`. */
  hookPgid?: number;
  /** Pids holding these `fuser` targets (ports, paths), read without killing. */
  fuser?: (args: string[]) => number[];
}

/**
 * Pure: the reason `command` is refused, or null. The hook script is this function in plain JS, so it uses nothing from
 * outside itself (everything it needs is declared inside).
 */
export function killVerdict(command: string, ctx: KillContext): string | null {
  const anc = ctx.ancestors;
  if (!anc.length) return null;
  const procs = ctx.procs ?? anc;
  const ancPid = new Set(anc.map((a) => a.pid));
  const ancPgid = new Set(anc.map((a) => a.pgid));
  const base = (t: string) => t.replace(/^.*\//, '');
  const out: string[] = [];
  const say = (what: string, a: Proc) => out.push(`${what} would also kill this agent's own process (pid ${a.pid}: ${a.args.slice(0, 50).replace(/\s+/g, ' ')}…)`);
  const rx = (pattern: string, icase = false) => {
    try {
      return new RegExp(pattern, icase ? 'i' : '');
    } catch {
      return { test: (t: string) => t.toLowerCase().includes(pattern.toLowerCase()) };
    }
  };

  /** The command as segments of words: quotes, escapes and `$( )` / backticks / `( )` / `; & | newline` taken apart. */
  const parse = (src: string): string[][] => {
    const segs: string[][] = [];
    let seg: string[] = [];
    let cur = '';
    let has = false;
    let q = '';
    // Quote state saved around `$( … )` and backticks: inside them the shell is parsing a command again.
    const saved: string[] = [];
    let bt: string | null = null;
    const word = () => {
      if (has) seg.push(cur);
      cur = '';
      has = false;
    };
    const cut = () => {
      word();
      if (seg.length) segs.push(seg);
      seg = [];
    };
    let i = 0;
    const open = (c: string) => {
      cut();
      if (c === '`') {
        if (bt === null) {
          bt = q;
          q = '';
        } else {
          q = bt;
          bt = null;
        }
      } else {
        saved.push(q);
        q = '';
        i++;
      }
    };
    for (; i < src.length; i++) {
      const c = src[i]!;
      if (q === "'") {
        if (c === "'") q = '';
        else cur += c;
        continue;
      }
      if (c === '\\') {
        if (src[i + 1] === '\n') i++;
        else if (i + 1 < src.length) {
          cur += src[++i];
          has = true;
        }
        continue;
      }
      if (q === '"') {
        if (c === '"') q = '';
        else if (c === '`' || (c === '$' && src[i + 1] === '(')) open(c);
        else cur += c;
        continue;
      }
      if (c === "'" || c === '"') {
        q = c;
        has = true;
      } else if (c === '`' || (c === '$' && src[i + 1] === '(')) open(c);
      else if (c === ')') {
        cut();
        if (saved.length) q = saved.pop()!;
      } else if (c === '(' || c === ';' || c === '&' || c === '|' || c === '\n') cut();
      else if (c === ' ' || c === '\t') word();
      else {
        cur += c;
        has = true;
      }
    }
    cut();
    return segs;
  };

  const WRAP = ['sudo', 'doas', 'env', 'nohup', 'setsid', 'exec', 'time', 'timeout', 'command', 'xargs', 'nice', 'ionice', 'stdbuf', 'builtin'];
  const WRAP_VALUE = new Set(['-u', '-g', '-n', '-s', '-I', '-L', '-P', '-d', '-E', '-k', '--user', '--group']);
  const SHELLS = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'su'];
  /** The command word of a segment (wrappers and assignments skipped), and its arguments. */
  const head = (seg: string[]): [string, string[]] => {
    let i = 0;
    for (;;) {
      const t = seg[i];
      if (t === undefined) return ['', []];
      if (/^\w+=/.test(t)) i++;
      else if (WRAP.includes(base(t))) {
        i++;
        while (i < seg.length && (/^-/.test(seg[i]!) || /^\d+[smhd]?$/.test(seg[i]!) || seg[i] === '{}')) i += WRAP_VALUE.has(seg[i]!) ? 2 : 1;
      } else return [base(t), seg.slice(i + 1)];
    }
  };
  const killsIn = (segs: string[][]) => segs.some((s) => {
    const [c, a] = head(s);
    if (SHELLS.includes(c) || c === 'eval') return /\b(kill|pkill|killall)\b|fuser/.test(a.join(' '));
    return c === 'kill' || c === 'pkill' || c === 'killall' || (c === 'fuser' && a.some((t) => /^-\w*k/.test(t)));
  });

  /** What `pkill` / `pgrep` would select among the processes, for these arguments. */
  const select = (cmd: string, args: string[]): { hits: Proc[]; all: Proc[] } => {
    let full = false, exact = false, icase = false, invert = false, oldest = false, newest = false, regex = false;
    const sel: Record<string, string[]> = {};
    const want: string[] = [];
    const VAL = new Set(['u', 'U', 'g', 'G', 'P', 's', 't', 'F', 'd', 'L', 'T', 'c']);
    const LONG: Record<string, string> = { parent: 'P', pgroup: 'g', session: 's', terminal: 't', euid: 'u', uid: 'U', group: 'G' };
    const take = (k: string, v: string) => (sel[k] ??= []).push(...v.split(','));
    for (let i = 0; i < args.length; i++) {
      const t = args[i]!;
      if (t === '--') {
        want.push(...args.slice(i + 1));
        break;
      }
      if (/^--[a-z]/.test(t)) {
        const [name, val] = t.slice(2).split(/=(.*)/s);
        if (name === 'full') full = true;
        else if (name === 'exact') exact = true;
        else if (name === 'ignore-case') icase = true;
        else if (name === 'inverse') invert = true;
        else if (name === 'oldest') oldest = true;
        else if (name === 'newest') newest = true;
        else if (name === 'regexp') regex = true;
        else if (name === 'signal') val === undefined && i++;
        else if (LONG[name!]) take(LONG[name!]!, val ?? args[++i] ?? '');
      } else if (/^-(SIG)?[A-Z][A-Z0-9]+$/.test(t) || /^-\d+$/.test(t)) continue;
      else if (/^-[A-Za-z0-9]+$/.test(t)) {
        for (let k = 1; k < t.length; k++) {
          const ch = t[k]!;
          if (cmd === 'killall' && (ch === 's' || ch === 'u' || ch === 'o' || ch === 'y' || ch === 'Z')) {
            // killall: -s SIGNAL, -u USER, -o / -y AGE, -Z CONTEXT: the value is not a pattern.
            const rest = t.slice(k + 1);
            const v = rest || (args[++i] ?? '');
            if (ch === 'u') take('u', v);
            break;
          }
          if (VAL.has(ch) && cmd !== 'killall') {
            const rest = t.slice(k + 1);
            take(ch, rest || (args[++i] ?? ''));
            break;
          }
          if (ch === 'f') full = true;
          else if (ch === 'x') exact = true;
          else if (ch === 'i') icase = true;
          else if (ch === 'v') invert = true;
          else if (ch === 'o') oldest = true;
          else if (ch === 'n') newest = true;
          else if (ch === 'r') regex = true;
          else if (ch === 'I') icase = true;
        }
      } else want.push(t);
    }
    const names = cmd === 'pkill' || cmd === 'pgrep' ? want.slice(0, 1) : want;
    const unknown = (v: string) => /[$`]/.test(v);
    const has = (list: string[] | undefined, f: (v: string) => boolean) => !list || list.some((v) => unknown(v) || f(v));
    const all = procs.filter((p) => {
      if (!has(sel.P, (v) => Number(v) === p.ppid)) return false;
      if (!has(sel.g, (v) => Number(v) === p.pgid || (Number(v) === 0 && p.pgid === ctx.hookPgid))) return false;
      if (!has(sel.s, (v) => Number(v) === p.sid)) return false;
      if (!has(sel.t, (v) => v.replace(/^\/dev\//, '') === p.tty.replace(/^\/dev\//, ''))) return false;
      const users = [...(sel.u ?? []), ...(sel.U ?? [])];
      if (users.length && !users.some((v) => unknown(v) || v === p.user)) return false;
      if (names.length) {
        const ok = names.some((n) => {
          const text = full && cmd !== 'killall' ? p.args : p.comm.slice(0, 15);
          if (cmd === 'killall' && !regex) return icase ? text.toLowerCase() === n.toLowerCase() : p.comm === n || text === n;
          if (exact) return icase ? text.toLowerCase() === n.toLowerCase() : text === n;
          return rx(n, icase).test(text);
        });
        if (invert ? ok : !ok) return false;
      } else if (!Object.keys(sel).length) return false;
      return true;
    });
    const dangerous = anc.filter((a) => all.some((p) => p.pid === a.pid));
    // `-n` / `-o` pick one process among the matches: an agent among several others may not be the one.
    const hits = (oldest || newest) && all.length > dangerous.length && !oldest ? [] : dangerous;
    return { hits, all };
  };

  const analyze = (src: string, depth: number, outerKills: boolean) => {
    const segs = parse(src);
    const kills = outerKills || killsIn(segs);
    // `grep -v X` in the pipeline: the lines X names are left out, so a hit X covers is not a target.
    const spares: string[] = [];
    for (const s of segs) {
      const [c, a] = head(s);
      if (c === 'grep' && a.some((t) => /^-\w*v/.test(t) || t === '--invert-match')) spares.push(...a.filter((t) => !t.startsWith('-')));
    }
    const spared = (a: Proc) => spares.some((p) => rx(p).test(a.args) || p === String(a.pid));
    for (const s of segs) {
      const [cmd, args] = head(s);
      if (SHELLS.includes(cmd) && depth < 4) {
        const at = args.findIndex((t) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t));
        if (at >= 0 && args[at + 1] !== undefined) analyze(args[at + 1]!, depth + 1, kills);
      } else if (cmd === 'eval' && depth < 4) analyze(args.join(' '), depth + 1, kills);
      else if (cmd === 'kill') {
        let sigDone = false;
        let first = true;
        for (let i = 0; i < args.length; i++) {
          const t = args[i]!;
          if (!sigDone) {
            if (t === '--') {
              sigDone = true;
              continue;
            }
            if (t === '-s' || t === '-n') {
              i++;
              first = false;
              continue;
            }
            if (first && /^-[A-Za-z0-9]+$/.test(t)) {
              first = false;
              continue;
            }
          }
          first = false;
          if (/^\$\{?PPID\}?$/.test(t)) {
            say('`kill $PPID` (the agent)', anc[0]!);
            continue;
          }
          if (!/^-?\d+$/.test(t)) continue;
          const n = Number(t);
          if (n === 0) {
            const mine = anc.find((a) => a.pgid === ctx.hookPgid);
            if (mine) say("`kill 0` (this shell's whole process group)", mine);
          } else if (n === -1) say('`kill -1` (every process)', anc[0]!);
          else if (n < 0) {
            const g = anc.find((a) => a.pgid === -n);
            if (g) say(`\`kill -- ${t}\` (process group ${-n})`, g);
          } else if (ancPid.has(n)) say(`\`kill ${n}\``, anc.find((a) => a.pid === n)!);
        }
      } else if (cmd === 'pkill' || cmd === 'killall' || (cmd === 'pgrep' && kills)) {
        for (const a of select(cmd, args).hits) if (cmd !== 'pgrep' || !spared(a)) say(`\`${cmd} ${args.join(' ')}\``, a);
      } else if (cmd === 'pidof' && kills) {
        for (const a of anc) if (args.some((n) => n === a.comm) && !spared(a)) say(`\`pidof ${args.join(' ')}\` feeding a kill`, a);
      } else if (cmd === 'fuser' && args.some((t) => /^-\w*k/.test(t))) {
        const targets = args.filter((t) => /^[\w./:@-]+$/.test(t) && !/^-/.test(t));
        for (const pid of ctx.fuser?.(targets) ?? []) if (ancPid.has(pid)) say(`\`fuser -k ${targets.join(' ')}\``, anc.find((a) => a.pid === pid)!);
      } else if (cmd === 'grep' && kills && !args.some((t) => /^-\w*v/.test(t))) {
        const e = args.indexOf('-e');
        const pat = e >= 0 ? args[e + 1] : args.find((t) => !t.startsWith('-'));
        if (pat) for (const a of anc) if (rx(pat).test(a.args) && !spared(a)) say(`\`grep ${pat}\` feeding a kill`, a);
      }
    }
  };
  analyze(command, 0, false);
  if (!out.length) return null;
  const own = anc.map((a) => a.pid).join(', ');
  return `${out[0]}. Not run. Find the pids first (\`pgrep -af <pattern>\`, or \`ss -ltnp\` for a port), leave out your own (${own}), and \`kill <pid>\` those. A kill of specific unrelated pids is allowed.`;
}

/** The hook as a node script (`~/.shephrd/kill-guard`): reads the hook JSON on stdin, prints a deny decision or nothing. */
export const KILL_GUARD_JS = `#!/usr/bin/env node
const { execFileSync } = require('child_process');
${killVerdict.toString()}
// The process table, and the chain above this hook (Claude Code, its tmux wrapper, tmux). A failed read means nothing to protect: pass.
function table() {
  let text = '';
  try { text = execFileSync('ps', ['-e', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'sid=', '-o', 'user:32=', '-o', 'tty=', '-o', 'args='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 << 20 }); } catch { return []; }
  const procs = [];
  for (const line of text.split('\\n')) {
    const m = /^\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\S+)\\s+(\\S+)\\s*(.*)$/.exec(line);
    if (m) procs.push({ pid: +m[1], ppid: +m[2], pgid: +m[3], sid: +m[4], user: m[5], tty: m[6], comm: m[7].split(/\\s+/)[0].replace(/^.*\\//, ''), args: m[7] });
  }
  return procs;
}
function fuserPids(args) {
  try { return (execFileSync('fuser', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).match(/\\d+/g) || []).map(Number); } catch (e) { return ((e && e.stdout ? String(e.stdout) : '').match(/\\d+/g) || []).map(Number); }
}
let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  let d = {};
  try { d = JSON.parse(raw); } catch {}
  const command = d.tool_name === 'Bash' && d.tool_input ? String(d.tool_input.command || '') : '';
  if (!/kill|pgrep|pidof|fuser|\\$\\(|\`|eval|sh -|bash -/.test(command)) return;
  let why = null;
  try {
    const procs = table();
    const byPid = new Map(procs.map((p) => [p.pid, p]));
    const ancestors = [];
    for (let p = byPid.get(process.ppid), n = 0; p && p.pid > 1 && n < 30; p = byPid.get(p.ppid), n++) ancestors.push(p);
    why = killVerdict(command, { ancestors, procs, hookPgid: (byPid.get(process.pid) || {}).pgid, fuser: fuserPids });
  } catch {}
  if (why) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } }));
});
`;
