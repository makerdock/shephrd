/**
 * What `prompt.ts` (Messages into a box) and `box-terminal.ts` (prompt reads and answers in a box) share: the one
 * per-box queue that keeps their keystrokes from interleaving, and the in-box check that Claude Code is the tty's
 * foreground process.
 */

/** One writer at a time per box: a pasted Message and an answer's keys must never land in one composer together. */
const queues = new Map<string, Promise<unknown>>();

/** Run `fn` after everything queued on `boxId` before it has settled. */
export function onBox<T>(boxId: string, fn: () => Promise<T>): Promise<T> {
  const mine = (queues.get(boxId) ?? Promise.resolve()).catch(() => {}).then(fn);
  queues.set(boxId, mine);
  void mine.catch(() => {}).finally(() => queues.get(boxId) === mine && queues.delete(boxId));
  return mine;
}

/**
 * Box-side JS (CommonJS), pasted into a script that has `path`, `run(cmd, args)` and `tty` (the tmux pane's tty) in
 * scope: defines `agentUp()`, true when Claude Code itself is in the tty's foreground group ('+'). Prework's tmux command
 * is "claude …; exec bash -l", so once Claude exits the pane is a shell, and nothing may be typed into it.
 */
export const CLAUDE_FOREGROUND_JS = String.raw`
const isClaude = (args) => {
  const [c, s] = args.trim().split(/\s+/);
  return path.basename(c || '') === 'claude' || (path.basename(c || '') === 'node' && /(^|\/)(claude|claude-code\/cli\.(js|mjs))$/.test(s || ''));
};
const agentUp = () => {
  let ps = '';
  try { ps = run('ps', ['-t', tty.replace(/^\/dev\//, ''), '-o', 'stat=,args=']); } catch {}
  return ps.split('\n').some((l) => { const m = /^\s*(\S+)\s+(.*)$/.exec(l); return m && m[1].includes('+') && isClaude(m[2]); });
};
`;
