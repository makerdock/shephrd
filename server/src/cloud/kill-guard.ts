import { execFileSync } from 'node:child_process';

/**
 * Self-kill guard, the box side: a Session's agent must not be able to `pkill -f next-server` and take itself out.
 *
 * Why it happens: Claude Code is started as `claude --dangerously-skip-permissions "<the whole brief>"`, so its command
 * line carries every word of the brief ("next-server", "vite", "playwright", …). `pkill -f <word>` (and `pgrep -f <word>
 * | xargs kill`) matches that command line, kills the agent and its tmux wrapper, and the Session is left with a dead
 * agent in a live box.
 *
 * ## Kill-guard is best-effort
 *
 * A syntactic guard on a shell command can never be a hard boundary, so this is a cheap safety net and the real
 * protection is elsewhere: `agent-live.ts` finds a dead agent (status `dead`, `close_session` works, the health check says
 * "agent died in box"), and the Session can be reopened or closed. The hook fails open on every error (a hung or
 * unreadable `ps`, bad JSON, an exception) and costs about 30 ms a Bash call.
 *
 * **Caught.** The command is read with a small shell tokenizer: quotes, escapes, `$'…'`, `pk''ill`, `ki""ll`, `${p}ill`
 * after `p=pk`, `${IFS}`, `$( )`, backticks, here-strings, `sh -c` / `bash -lc` / `eval` wrappers, `;` `&&` `||` `|` `&`
 * chains, and keywords and grouping (`{ }`, `if/then/else/fi`, `for/while/until … do … done`, `case`, `( )`, a pipeline
 * into `while read`). Every kill found is resolved against the real process table (`ps -e`), the way the kill would be:
 * - `pkill` / `pgrep` / `killall` / `skill` / `busybox …` with the same selection (`-f -x -i -v -n -o`, `-P -g -s -t`,
 *   `-u` / `-U` by name or number, any flag order). The user's pattern is never run as a JS RegExp: it is matched with
 *   `grep -E` under a timeout, so POSIX classes and `\\<\\>` behave as in pkill and a pathological pattern cannot hang;
 * - `kill` of the agent's pid or an ancestor's, `$PPID`, `kill 0`, `kill -- -<pgid>`, `kill -9 -1`;
 * - pids from `pgrep`, `pidof`, `grep`, `awk` / `sed` / `perl` patterns over `ps`, `ps -o ppid= -p $$`, `cat FILE`,
 *   `$(<FILE)`, `xargs kill < FILE`, `echo <pid> | xargs kill`, `fuser -k`;
 * - `tmux kill-server`, and `kill-session` / `-window` / `-pane` of the agent's own session;
 * - `python` / `node` / `perl` / `ruby` one-liners that call kill with a literal agent pid or `getppid()`.
 * Not blocked: `kill <unrelated pid>`, `kill -0` (it only probes), `pkill -f <something the agent's command line lacks>`,
 * `lsof -ti:PORT | xargs kill`, `fuser -k PORT/tcp` of another process, lists that only read.
 *
 * **Not caught** (out of scope; the death shows as `dead` instead): anything built at run time, such as a script written
 * to a file and run, base64 piped to `sh`, `eval "$(…)"` of a computed string, an alias, a pattern held in a variable
 * the command never sets; a pattern from a `$( )` that the guard cannot read; an agent that deletes the hook or edits
 * `settings.json`; `systemctl kill`.
 *
 * Why a hook and not a distinct process name or cgroup: the name or cgroup of the agent would still be matched by
 * `pkill -f` (its command line is what matches), so the only real fixes are to keep the brief off the command line
 * (changes what the first message is and how its delivery is confirmed) or to isolate the agent in its own cgroup/PID
 * namespace (the box template has neither).
 */

/** The tools the hook is registered for. */
export const KILL_GUARD_MATCHER = 'Bash';

export interface Proc {
  pid: number;
  ppid: number;
  pgid: number;
  sid: number;
  uid?: number;
  user: string;
  tty: string;
  /** Seconds since it started (`etimes`); smaller is newer. Absent: unknown. */
  age?: number;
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
  /** The numbers in a file (a pidfile). */
  readPids?: (file: string) => number[];
  /**
   * Which of `texts` an extended regex matches (`anchored`: the whole text, as `pkill -x`). `grepMatch` in the hook. The
   * user's pattern is never compiled as a JS RegExp; without this the pattern is a literal substring.
   */
  match?: (pattern: string, texts: string[], icase: boolean, anchored: boolean) => boolean[];
}

/**
 * Which of `texts` the POSIX extended regex `pattern` matches, by `grep -E` under a 1 s timeout (a pattern pkill accepts
 * behaves the same, and a hostile one cannot hang this). An invalid pattern or a timeout falls back to a substring test.
 * A shared deadline (`globalThis.__killDeadline`, set by the hook) makes it answer "no match" once the hook's time is up.
 */
export function grepMatch(pattern: string, texts: string[], icase: boolean, anchored: boolean): boolean[] {
  const none = texts.map(() => false);
  const g = globalThis as { __killDeadline?: number };
  if (!texts.length || (g.__killDeadline && Date.now() > g.__killDeadline)) return none;
  const flat = texts.map((t) => t.replace(/[\r\n]+/g, ' '));
  try {
    const out = execFileSync('grep', ['-n', '-E', ...(icase ? ['-i'] : []), '-e', anchored ? `^(${pattern})$` : pattern], { input: `${flat.join('\n')}\n`, encoding: 'utf8', timeout: 1000, stdio: ['pipe', 'pipe', 'ignore'], maxBuffer: 16 << 20 });
    const hit = new Set((out.match(/^\d+(?=:)/gm) ?? []).map((n) => Number(n) - 1));
    return texts.map((_, i) => hit.has(i));
  } catch (e) {
    if ((e as { status?: number }).status === 1) return none;
    const p = icase ? pattern.toLowerCase() : pattern;
    return flat.map((t) => (anchored ? (icase ? t.toLowerCase() : t) === p : (icase ? t.toLowerCase() : t).includes(p)));
  }
}

/**
 * Pure: the reason `command` is refused, or null. `ctx` may be a function, called only when the command has a kill in it
 * (so reading the process table costs nothing for any other command). The hook script is this function in plain JS, so it
 * uses nothing from outside itself (everything it needs is declared inside).
 */
export function killVerdict(command: string, given: KillContext | (() => KillContext)): string | null {
  let loaded: KillContext | null = null;
  const ctx = (): KillContext => (loaded ??= typeof given === 'function' ? given() : given);
  const base = (t: string) => t.replace(/^.*\//, '');
  const out: string[] = [];
  const HOLE = '\u0001';
  const unknown = (v: string) => v.includes(HOLE) || /\$/.test(v);
  /** A pattern with a substitution or variable left in it (a `$` that anchors the end of a pattern is not one). */
  const unknownPattern = (v: string) => v.includes(HOLE) || /\$[\w{(]/.test(v);

  /** The command as segments of words: quotes, escapes and `$( )` / backticks / `( )` / `; & | newline` taken apart. */
  const parse = (src: string): string[][] => {
    const segs: string[][] = [];
    let seg: string[] = [];
    let cur = '';
    let has = false;
    let q = '';
    // Quote state saved around `$( … )` and backticks: inside them the shell is parsing a command again.
    const saved: string[] = [];
    // The words of the command a substitution sits in, set aside while the substitution's own command is read.
    const outer: string[][] = [];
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
      // A substitution inside a word leaves a hole in it: its value is not known here. (A closing backtick leaves none.)
      if (c === '`' && bt !== null) {
        // The closing backtick: back to the command it sat in.
        cut();
        seg = outer.pop()!;
        q = bt;
        bt = null;
        return;
      }
      cur += HOLE;
      has = true;
      word();
      outer.push(seg);
      seg = [];
      if (c === '`') {
        bt = q;
        q = '';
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
          // In double quotes a backslash only escapes $ ` " \ (so `"\<x\>"` keeps its backslashes for grep).
          if (q === '"' && !'$`"\\'.includes(src[i + 1]!)) cur += c;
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
      if (c === '$' && src[i + 1] === "'") {
        // $'…': ANSI-C quoting.
        i += 2;
        has = true;
        for (; i < src.length && src[i] !== "'"; i++) {
          if (src[i] === '\\' && i + 1 < src.length) {
            const n = src[++i]!;
            const hex = n === 'x' ? /^[0-9a-fA-F]{1,2}/.exec(src.slice(i + 1)) : null;
            const oct = /^[0-7]/.test(n) ? /^[0-7]{1,3}/.exec(src.slice(i)) : null;
            if (hex) {
              cur += String.fromCharCode(parseInt(hex[0], 16));
              i += hex[0].length;
            } else if (oct) {
              cur += String.fromCharCode(parseInt(oct[0], 8));
              i += oct[0].length - 1;
            } else cur += n === 'n' ? '\n' : n === 't' ? '\t' : n === 'e' ? '\u001b' : n;
          } else cur += src[i];
        }
      } else if (c === "'" || c === '"') {
        q = c;
        has = true;
      } else if (c === '`' || (c === '$' && src[i + 1] === '(')) open(c);
      else if (c === ')') {
        cut();
        if (saved.length) {
          q = saved.pop()!;
          seg = outer.pop()!;
        }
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

  /** `$name`, `${name}`, `${name:-default}` of variables the command itself set; `${IFS}` is a space. Unknown stay as they are. */
  const expand = (segs: string[][]): string[][] => {
    const vars: Record<string, string> = {};
    const known = (n: string, def?: string) => (n === 'IFS' ? ' ' : n in vars ? vars[n]! : def);
    const sub = (t: string) => t.replace(/\$\{(\w+)(?::?[-=]([^}]*))?\}|\$(\w+)/g, (m, a, def, b) => known(a ?? b, def) ?? m);
    return segs.map((seg) => {
      const words = seg.flatMap((t) => {
        const e = /\$\{?IFS\}?/.test(t) ? sub(t).split(/\s+/).filter(Boolean) : [sub(t)];
        return e;
      });
      if (words.length && words.every((w) => /^\w+=/.test(w) || w === 'export' || w === 'local' || w === 'declare')) for (const w of words) {
        const m = /^(\w+)=(.*)$/s.exec(w);
        if (m) vars[m[1]!] = m[2]!;
      }
      return words;
    });
  };

  const WRAP = ['sudo', 'doas', 'env', 'nohup', 'setsid', 'exec', 'time', 'timeout', 'command', 'xargs', 'nice', 'ionice', 'stdbuf', 'builtin', 'busybox', 'chroot'];
  const WRAP_VALUE = new Set(['-u', '-g', '-n', '-s', '-I', '-L', '-P', '-d', '-E', '-k', '--user', '--group']);
  const KEYWORDS = new Set(['{', '}', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'for', 'case', 'esac', '!', 'coproc', 'function', 'select']);
  const SHELLS = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'su'];
  const INTERPRETERS = ['python', 'python2', 'python3', 'node', 'nodejs', 'perl', 'ruby', 'php', 'bun', 'deno'];
  /** The command word of a segment (keywords, wrappers and assignments skipped), and its arguments. */
  const head = (seg: string[]): [string, string[]] => {
    let i = 0;
    for (;;) {
      const t = seg[i];
      if (t === undefined) return ['', []];
      if (/^\w+=/.test(t) || KEYWORDS.has(t)) i++;
      else if (WRAP.includes(base(t))) {
        i++;
        while (i < seg.length && (/^-/.test(seg[i]!) || /^\d+[smhd]?$/.test(seg[i]!) || seg[i] === '{}')) i += WRAP_VALUE.has(seg[i]!) ? 2 : 1;
      } else return [base(t), seg.slice(i + 1)];
    }
  };
  const killish = (c: string, a: string[]) => c === 'kill' || c === 'pkill' || c === 'killall' || c === 'skill' || c === 'snice' || (c === 'fuser' && a.some((t) => /^-\w*k/.test(t))) || (c === 'tmux' && a.some((t) => /^kill-/.test(t))) || (INTERPRETERS.includes(c) && /kill/.test(a.join(' ')));
  const killsIn = (segs: string[][]) => segs.some((s) => {
    const [c, a] = head(s);
    if (SHELLS.includes(c) || c === 'eval') return /\b(kill|pkill|killall|skill)\b|fuser/.test(a.join(' '));
    return killish(c, a);
  });

  const say = (what: string, a: { pid: number; args: string }) => out.push(`${what} would also kill this agent's own process (pid ${a.pid}: ${a.args.slice(0, 50).replace(/\s+/g, ' ')}…)`);
  const mine = () => ctx().ancestors;
  const ancPid = () => new Set(mine().map((a) => a.pid));
  const matchOf = (pattern: string, texts: string[], icase: boolean, anchored: boolean): boolean[] => {
    const m = ctx().match;
    if (m) return m(pattern, texts, icase, anchored);
    const p = icase ? pattern.toLowerCase() : pattern;
    return texts.map((t) => (anchored ? (icase ? t.toLowerCase() : t) === p : (icase ? t.toLowerCase() : t).includes(p)));
  };

  /** What `pkill` / `pgrep` would select among the processes, for these arguments: the agent processes among them. */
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
          else if (ch === 'i' || ch === 'I') icase = true;
          else if (ch === 'v') invert = true;
          else if (ch === 'o') oldest = true;
          else if (ch === 'n') newest = true;
          else if (ch === 'r') regex = true;
        }
      } else want.push(t);
    }
    const names = (cmd === 'pkill' || cmd === 'pgrep' ? want.slice(0, 1) : want).filter((n) => !unknownPattern(n));
    const { ancestors: anc, hookPgid } = ctx();
    const procs = ctx().procs ?? anc;
    const has = (list: string[] | undefined, f: (v: string) => boolean) => !list || list.some((v) => unknown(v) || f(v));
    let all = procs.filter((p) => {
      if (!has(sel.P, (v) => Number(v) === p.ppid)) return false;
      if (!has(sel.g, (v) => Number(v) === p.pgid || (Number(v) === 0 && p.pgid === hookPgid))) return false;
      if (!has(sel.s, (v) => Number(v) === p.sid)) return false;
      if (!has(sel.t, (v) => v.replace(/^\/dev\//, '') === p.tty.replace(/^\/dev\//, ''))) return false;
      const users = [...(sel.u ?? []), ...(sel.U ?? [])];
      if (users.length && !users.some((v) => unknown(v) || v === p.user || (p.uid !== undefined && v === String(p.uid)))) return false;
      return true;
    });
    if (names.length) {
      const ok = new Array<boolean>(all.length).fill(false);
      for (const n of names) {
        if (cmd === 'killall' && !regex) all.forEach((p, i) => (ok[i] ||= (icase ? p.comm.toLowerCase() === n.toLowerCase() : p.comm === n)));
        else {
          const texts = all.map((p) => (full && cmd !== 'killall' ? p.args : p.comm.slice(0, 15)));
          matchOf(n, texts, icase, exact).forEach((m, i) => (ok[i] ||= m));
        }
      }
      // A pattern the guard cannot read (a substitution, an unset variable) selects nothing it can see.
      all = all.filter((_, i) => (invert ? !ok[i] : ok[i]));
    } else if (!Object.keys(sel).length) return { hits: [], all: [] };
    // `-n` / `-o` pick the newest / oldest of the matches: the agent is a hit when it is (or ties for) that one.
    let pick = all;
    if ((newest || oldest) && all.length) {
      const ages = all.map((p) => p.age).filter((a): a is number => a !== undefined);
      if (ages.length === all.length) {
        const best = oldest ? Math.max(...ages) : Math.min(...ages);
        pick = all.filter((p) => p.age === best);
      }
    }
    return { hits: anc.filter((a) => pick.some((p) => p.pid === a.pid)), all };
  };

  const analyze = (src: string, depth: number, outerKills: boolean) => {
    const segs = expand(parse(src));
    const kills = outerKills || killsIn(segs);
    // `grep -v X` in the pipeline: the lines X names are left out, so a hit X covers is not a target.
    const spares: string[] = [];
    for (const s of segs) {
      const [c, a] = head(s);
      if (c === 'grep' && a.some((t) => /^-\w*v/.test(t) || t === '--invert-match')) spares.push(...a.filter((t) => !t.startsWith('-')));
    }
    const spared = (a: Proc) => spares.some((p) => String(a.pid) === p || matchOf(p, [a.args], false, false)[0]);
    // Files read into a kill: `kill $(cat F)`, `kill $(<F)`, `xargs kill < F`, `cat F | xargs kill`.
    const files: string[] = [];
    const numbers: number[] = [];
    for (const s of segs) {
      for (let i = 0; i < s.length; i++) {
        const t = s[i]!;
        if (t === '<' && s[i + 1]) files.push(s[i + 1]!);
        else if (/^<[^<]/.test(t)) files.push(t.slice(1));
      }
      const [c, a] = head(s);
      if (c === 'cat') files.push(...a.filter((t) => !t.startsWith('-')));
      if (c === 'echo' || c === 'printf') for (const t of a) for (const n of t.match(/\d+/g) ?? []) numbers.push(Number(n));
    }
    for (const s of segs) {
      const [cmd, args] = head(s);
      if (SHELLS.includes(cmd) && depth < 4) {
        const at = args.findIndex((t) => /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t));
        if (at >= 0 && args[at + 1] !== undefined) analyze(args[at + 1]!, depth + 1, kills);
        // `bash <<< "pkill …"`
        for (const t of s) if (t.startsWith('<<<')) analyze(t.slice(3), depth + 1, kills);
      } else if (cmd === 'eval' && depth < 4) analyze(args.join(' '), depth + 1, kills);
      else if (cmd === 'kill') {
        // `kill -0` only probes; `kill -l` lists.
        if (args[0] === '-0' || args[0] === '-l' || args[0] === '-L' || ((args[0] === '-s' || args[0] === '-n') && args[1] === '0')) continue;
        let sigDone = false;
        let first = true;
        const pids: number[] = [];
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
            say('`kill $PPID` (the agent)', mine()[0]!);
            continue;
          }
          if (!/^-?\d+$/.test(t)) continue;
          const n = Number(t);
          pids.push(n);
          if (n === 0) {
            const m = mine().find((a) => a.pgid === ctx().hookPgid);
            if (m) say("`kill 0` (this shell's whole process group)", m);
          } else if (n === -1) say('`kill -1` (every process)', mine()[0]!);
          else if (n < 0) {
            const g = mine().find((a) => a.pgid === -n);
            if (g) say(`\`kill -- ${t}\` (process group ${-n})`, g);
          } else if (ancPid().has(n)) say(`\`kill ${n}\``, mine().find((a) => a.pid === n)!);
        }
      } else if (cmd === 'pkill' || cmd === 'killall' || (cmd === 'pgrep' && kills)) {
        for (const a of select(cmd, args).hits) if (cmd !== 'pgrep' || !spared(a)) say(`\`${cmd} ${args.join(' ')}\``, a);
      } else if (cmd === 'skill' || cmd === 'snice') {
        // procps skill: any word is a user, tty, command name or pid.
        for (const a of mine()) if (args.some((w) => !w.startsWith('-') && (w === a.comm || w === a.user || w === String(a.pid) || w === a.tty.replace(/^\/dev\//, '')))) say(`\`${cmd} ${args.join(' ')}\``, a);
      } else if (cmd === 'pidof' && kills) {
        for (const a of mine()) if (args.some((n) => n === a.comm) && !spared(a)) say(`\`pidof ${args.join(' ')}\` feeding a kill`, a);
      } else if (cmd === 'fuser' && args.some((t) => /^-\w*k/.test(t))) {
        const targets = args.filter((t) => /^[\w./:@-]+$/.test(t) && !/^-/.test(t));
        for (const pid of ctx().fuser?.(targets) ?? []) if (ancPid().has(pid)) say(`\`fuser -k ${targets.join(' ')}\``, mine().find((a) => a.pid === pid)!);
      } else if (cmd === 'tmux') {
        const at = args.findIndex((t) => /^kill-(server|session|window|pane)$/.test(t));
        if (at >= 0) {
          const t = args[args.indexOf('-t') + 1] ?? '';
          const own = /(?:^|\s)-s\s+(\S+)/.exec(mine().find((a) => a.comm.startsWith('tmux'))?.args ?? '')?.[1] ?? 'agent';
          const target = t.replace(/^=/, '').split(':')[0]!;
          if (args[at] === 'kill-server' || args.indexOf('-t') < 0 || target === own || target.startsWith('$') || unknown(t)) say(`\`tmux ${args[at]}\``, mine().find((a) => a.comm.startsWith('tmux')) ?? mine().at(-1)!);
        }
      } else if (INTERPRETERS.includes(cmd) && /kill/.test(args.join(' '))) {
        const text = args.join(' ');
        const pg = new Set(mine().map((a) => a.pgid));
        if (/getppid|process\.ppid|getpgrp|os\.kill\(\s*0\b|killpg/.test(text)) say(`\`${cmd}\` killing its parent`, mine()[0]!);
        else for (const n of text.match(/\d+/g) ?? []) if (ancPid().has(Number(n)) || pg.has(Number(n))) say(`\`${cmd}\` killing pid ${n}`, mine().find((a) => a.pid === Number(n) || a.pgid === Number(n))!);
      } else if (kills && cmd === 'ps') {
        // A pid taken from `ps` that is the parent of this shell (the agent): `ps -o ppid= -p $$`, `--ppid`.
        if (args.some((t) => /ppid|^\$\$$|^\$\{?PPID\}?$/.test(t))) say('`ps` picking this shell\'s parent for a kill', mine()[0]!);
      } else if (kills && (cmd === 'grep' || cmd === 'awk' || cmd === 'gawk' || cmd === 'mawk' || cmd === 'sed' || cmd === 'perl') && !args.some((t) => /^-\w*v/.test(t) && cmd === 'grep')) {
        // The pattern of a filter over `ps`: it picks the processes that get killed.
        const pats = cmd === 'grep' ? [args[args.indexOf('-e') + 1] ?? args.find((t) => !t.startsWith('-')) ?? ''] : args.flatMap((t) => [...t.matchAll(/\/((?:[^/\\]|\\.)+)\//g)].map((m) => m[1]!));
        // What the filter reads is a `ps` line: user, pid, …, command line.
        for (const p of pats) if (p && !unknownPattern(p)) for (const a of mine()) if (matchOf(p, [`${a.user} ${a.pid} ${a.args}`], false, false)[0] && !spared(a)) say(`\`${cmd} ${p}\` feeding a kill`, a);
      }
    }
    if (kills) {
      for (const f of files) if (!unknown(f) && /^[\w./~-]+$/.test(f) && ctx().readPids) for (const n of ctx().readPids!(f)) if (ancPid().has(n)) say(`pids read from ${f}`, mine().find((a) => a.pid === n)!);
      if (segs.some((s) => { const [c] = head(s); return c === 'xargs' || s.includes('xargs') || s.includes('kill'); })) for (const n of numbers) if (ancPid().has(n)) say(`pid ${n} piped to a kill`, mine().find((a) => a.pid === n)!);
    }
  };
  analyze(command, 0, false);
  if (!out.length) return null;
  const own = mine().map((a) => a.pid).join(', ');
  return `${out[0]}. Not run. Find the pids first (\`pgrep -af <pattern>\`, or \`ss -ltnp\` for a port), leave out your own (${own}), and \`kill <pid>\` those. A kill of specific unrelated pids is allowed.`;
}

/** The hook as a node script (`~/.shephrd/kill-guard`): reads the hook JSON on stdin, prints a deny decision or nothing. */
export const KILL_GUARD_JS = `#!/usr/bin/env node
const { execFileSync } = require('child_process');
const fs = require('fs');
// The whole hook gets about 2.5 s; past it every helper answers "nothing found", so the command goes through (fail open).
globalThis.__killDeadline = Date.now() + 2500;
${grepMatch.toString()}
${killVerdict.toString()}
// The process table, and the chain above this hook (Claude Code, its tmux wrapper, tmux). A failed read means nothing to protect: pass.
function table() {
  let text = '';
  try { text = execFileSync('ps', ['-e', '-o', 'pid=', '-o', 'ppid=', '-o', 'pgid=', '-o', 'sid=', '-o', 'etimes=', '-o', 'uid=', '-o', 'user:32=', '-o', 'tty=', '-o', 'args='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 16 << 20, timeout: 2000 }); } catch { return []; }
  const procs = [];
  for (const line of text.split('\\n')) {
    const m = /^\\s*(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\d+)\\s+(\\S+)\\s+(\\S+)\\s*(.*)$/.exec(line);
    if (m) procs.push({ pid: +m[1], ppid: +m[2], pgid: +m[3], sid: +m[4], age: +m[5], uid: +m[6], user: m[7], tty: m[8], comm: m[9].split(/\\s+/)[0].replace(/^.*\\//, ''), args: m[9] });
  }
  return procs;
}
function fuserPids(args) {
  try { return (execFileSync('fuser', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 1000 }).match(/\\d+/g) || []).map(Number); } catch (e) { return ((e && e.stdout ? String(e.stdout) : '').match(/\\d+/g) || []).map(Number); }
}
function readPids(file) {
  try { const p = file.replace(/^~/, process.env.HOME || '~'); if (fs.statSync(p).size > 65536) return []; return (fs.readFileSync(p, 'utf8').match(/\\d+/g) || []).map(Number); } catch { return []; }
}
let raw = '';
process.stdin.on('data', (d) => (raw += d));
process.stdin.on('end', () => {
  let d = {};
  try { d = JSON.parse(raw); } catch {}
  const command = d.tool_name === 'Bash' && d.tool_input ? String(d.tool_input.command || '') : '';
  if (!command) return;
  let why = null;
  try {
    why = killVerdict(command, () => {
      const procs = table();
      const byPid = new Map(procs.map((p) => [p.pid, p]));
      const ancestors = [];
      for (let p = byPid.get(process.ppid), n = 0; p && p.pid > 1 && n < 30; p = byPid.get(p.ppid), n++) ancestors.push(p);
      return { ancestors, procs, hookPgid: (byPid.get(process.pid) || {}).pgid, fuser: fuserPids, readPids, match: grepMatch };
    });
  } catch {}
  if (why) process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: why } }));
});
`;
