import { createHash } from 'node:crypto';
import type { ScreenPrompt } from '@shephrd/shared';

/**
 * Reads the prompt a stuck agent's terminal is waiting on straight off its visible screen, with no model call: the
 * question and its options in order, so a card can show them as buttons and an answer can be typed as keys.
 *
 * - A TUI menu: a cursor (`❯`, `›`, `❭`, `>`, `→`) on one of two or more options, numbered (`1. Yes`) or not
 *   (Claude Code's folder trust: `❯ No, exit` / `Yes, I trust this folder`), often over a footer such as
 *   "Enter to confirm · Esc to cancel". Answered with arrow keys then Enter: a digit does nothing in many of them.
 * - A y/n question: a last line ending in `(y/n)`, `[Y/n]`, `(yes/no)` or npx's `(y)`. Answered with `y`/`n` then Enter.
 * - Anything else is `unknown`: the screen's last lines and a reply box (text then Enter).
 *
 * Known prompts get a plain-English question: Claude Code's and Codex's folder trust, Codex's hook review, Claude Code's
 * permission menus ("Do you want to proceed?"). `destructive` flags prompts the user must decide with care.
 * Recorded screens: `fixtures/screens/`, tested in screen.test.ts.
 */

/** A cursor mark at the start of a menu row. `❭` is Devin's. */
const CURSOR = /^(\s*)(❯|›|❭|>|→)\s?/;
/** `1. label`, `1) label`, Devin's `1 label`. */
const NUMBERED = /^(\d{1,2})(?:[.)]\s*|\s+)(\S.*)$/;
/** Menu footers: Claude Code "Enter to confirm · Esc to cancel", Codex "enter confirm · esc skip", Devin "↵ confirm". */
const FOOTER = /(enter|↵)\s+(to\s+)?(confirm|continue|select)\b|\besc\s+to\s+cancel\b|↑\/?↓\s*(to\s+)?(navigate|select)/i;
/** Rows that are chrome, not text: rules, box edges, "Security guide". */
const CHROME = /^[\s─━╌┄═│┃╭╮╰╯┌┐└┘|·•-]*$/;
/**
 * Text a Session's own harness or Shephrd types into a pane (`[shephrd] The Mac is overloaded…`, `[from the Workspace
 * agent] …`, `[from the Supervisor] …`). Claude Code echoes it on a `❯` row, which is not a menu cursor.
 */
const INJECTED = /^\[(shephrd|from the (workspace agent|supervisor|project agent))\]/i;
/** A finished turn's footer: `✻ Worked for 13m 5s · done 1:49 PM`. The agent ended normally; it isn't blocked. */
const TURN_DONE = /\bfor\s+(?:\d+h\s*)?(?:\d+m\s*)?\d+s\s*·\s*done\b/i;
/** Signs an agent is mid-turn: Claude Code's `esc to interrupt`, its spinner (`✽ Herding… (1m 11s)`), a running tool row. */
const BUSY = /\besc(?:ape)?\s+to\s+interrupt\b|^[✻✽✶✳✢·*]\s+\S.*…\s*\(\d|^(?:⎿\s+)?Running\b.*·\s*\d+[smh]\b/i;
/** How many of the last non-blank rows the busy signs are looked for in. */
const BUSY_ROWS = 10;
const YESNO = /\s*[([]\s*(y\/n|y\/N|Y\/n|Y\/N|yes\/no|y|Y)\s*[)\]]\s*[:?]?\s*$/;

/** How many rows of the screen's tail a prompt may sit in: a prompt is at the bottom, history above it isn't one. */
const TAIL_ROWS = 40;
/** The menu's last option must be at most this many non-blank rows above the end (the footer and hints sit below). */
const NEAR_END = 8;
/** Rows of the screen kept for a card. */
const SCREEN_ROWS = 20;

export interface ParsedScreen {
  kind: ScreenPrompt['kind'];
  question: string | null;
  detail: string | null;
  options: ScreenPrompt['options'];
  /** The option the cursor is on (menus), else 0. */
  cursor: number;
  freeText: boolean;
  destructive: boolean;
  reason: string | null;
  screen: string;
  /** What the prompt asks, without the cursor position: the same prompt keeps it while the cursor moves. */
  fingerprint: string;
  /** Which known prompt this is, if any (`trust`, `hooks`, `permission`). */
  known: 'trust' | 'hooks' | 'permission' | null;
  /** The screen shows an agent mid-turn (spinner, running tool, "esc to interrupt"): it is not waiting on anything. */
  busy: boolean;
  /** The options' screen positions when the menu isn't a column (Devin's scope row), for `inputFor`. */
  grid?: Menu['grid'];
}

const flat = (s: string) => s.replace(/\s+/g, ' ').trim();

/** The screen's rows without trailing blanks and terminal padding, its last `TAIL_ROWS`. */
function tailRows(screen: string): string[] {
  const rows = screen.replace(/\r/g, '').split('\n').map((r) => r.replace(/\s+$/, ''));
  while (rows.length && !rows.at(-1)) rows.pop();
  return rows.slice(-TAIL_ROWS);
}

/** The last non-blank rows, as shown (the card's Details and the whole of an `unknown` card). */
export function screenTail(screen: string, n = SCREEN_ROWS): string {
  const rows = tailRows(screen);
  const out: string[] = [];
  for (let i = rows.length - 1; i >= 0 && out.length < n; i--) {
    if (rows[i]!.trim() || (out.length && out[0]!.trim())) out.unshift(rows[i]!);
  }
  // Common indentation off, so it reads as a block.
  const indent = Math.min(...out.filter((r) => r.trim()).map((r) => r.length - r.trimStart().length));
  return out.map((r) => r.slice(Number.isFinite(indent) ? indent : 0)).join('\n').trim();
}

interface Menu {
  options: { key: string; label: string; description: string | null }[];
  cursor: number;
  /** Row indices: the first option's and the last option's (with its continuation rows). */
  first: number;
  last: number;
  /**
   * The options' screen positions when the menu isn't a column: Devin's permission menu draws its scope as
   * `Allow ← ▓ → Once Exec(gh issue)` on the cursor row — ←→ moves between the scopes on that row, ↑↓ between
   * it and the rows below. `row` is relative to that row (0), `col` the scope's place on it.
   */
  grid?: { cursor: { row: number; col: number }; options: { row: number; col: number }[] };
}

/** A row's option text, after any cursor mark: its column, and the text. */
function optionText(row: string): { col: number; text: string; marked: boolean } {
  const m = CURSOR.exec(row);
  if (m) {
    const col = m[0].length;
    return { col, text: row.slice(col).trim(), marked: true };
  }
  const col = row.length - row.trimStart().length;
  return { col, text: row.trim(), marked: false };
}

/**
 * Codex sometimes draws a numbered menu on one row: `› 1. Review hooks  2. Trust all  3. Continue`. Split such a row
 * into its options (two or more consecutive numbers from 1), else null.
 */
function inlineMenu(row: string): Menu | null {
  const { text, marked } = optionText(row);
  const parts = text.split(/\s{2,}(?=\d{1,2}[.)]\s)/);
  if (parts.length < 2) return null;
  const options: Menu['options'] = [];
  for (const [i, p] of parts.entries()) {
    const m = NUMBERED.exec(p.trim());
    if (!m || Number(m[1]) !== i + 1) return null;
    options.push({ key: m[1]!, label: m[2]!.trim(), description: null });
  }
  return marked ? { options, cursor: 0, first: -1, last: -1 } : null;
}

/**
 * A Devin permission scope row — `Allow ← ▓ → Once Exec(gh issue)` — as its segments and the one the slider
 * marks (it sits just right of the focused scope; without arrows on the row, null).
 */
function scopeRow(text: string): { labels: string[]; cursor: number } | null {
  if (!/[←→]/.test(text)) return null;
  const labels = text.split(/←[^→]*→|[←→]|\s{2,}/).map((s) => s.trim()).filter(Boolean);
  if (labels.length < 2) return null;
  const before = text.slice(0, text.search(/[←→]/)).trim();
  const cursor = before ? labels.findIndex((l) => before === l || before.endsWith(` ${l}`)) : -1;
  return { labels, cursor: cursor < 0 ? 0 : cursor };
}

/** The menu around the last cursor row near the end of `rows`, or null. */
function findMenu(rows: string[]): Menu | null {
  // The last non-blank rows: a menu's cursor is among them.
  const nonBlank = rows.map((r, i) => (r.trim() ? i : -1)).filter((i) => i >= 0);
  const window = new Set(nonBlank.slice(-(NEAR_END + 12)));
  let at = -1;
  for (let i = rows.length - 1; i >= 0; i--) {
    if (!window.has(i)) continue;
    const o = optionText(rows[i]!);
    if (o.marked && o.text && !CHROME.test(o.text) && !INJECTED.test(o.text)) {
      at = i;
      break;
    }
  }
  if (at < 0) return null;
  const inline = inlineMenu(rows[at]!);
  if (inline) return { ...inline, first: at, last: at };

  const cur = optionText(rows[at]!);
  const numbered = NUMBERED.exec(cur.text);
  type Opt = { row: number; key: string | null; label: string; more: string[] };
  const opts: Opt[] = [{ row: at, key: numbered ? numbered[1]! : null, label: numbered ? numbered[2]!.trim() : cur.text, more: [] }];
  const col = cur.col;

  // A sibling option row: numbered (when the cursor's is), or starting at the cursor row's text column.
  const sibling = (i: number): { key: string | null; label: string } | null => {
    const row = rows[i]!;
    if (!row.trim()) return null;
    const o = optionText(row);
    if (CHROME.test(o.text) || FOOTER.test(o.text)) return null;
    if (numbered) {
      const m = NUMBERED.exec(o.text);
      if (!m) return null;
      // Same column, give or take the marker's width.
      if (Math.abs(o.col - col) > 2) return null;
      return { key: m[1]!, label: m[2]!.trim() };
    }
    if (o.col !== col) return null;
    return { key: null, label: o.text };
  };
  // A wrapped label or a description under an option: indented deeper than the option text.
  const continuation = (i: number): string | null => {
    const row = rows[i]!;
    if (!row.trim()) return null;
    const o = optionText(row);
    if (o.marked || CHROME.test(o.text) || FOOTER.test(o.text)) return null;
    return o.col > col ? o.text : null;
  };

  // Up: siblings above the cursor (each possibly followed by continuation rows already passed).
  let pending: string[] = [];
  for (let i = at - 1; i >= 0; i--) {
    const s = sibling(i);
    if (s) {
      opts.unshift({ row: i, key: s.key, label: s.label, more: pending });
      pending = [];
      continue;
    }
    const c = continuation(i);
    if (c !== null) {
      pending.unshift(c);
      continue;
    }
    break;
  }
  // Down: continuation rows of the current last option, then siblings.
  let last = at;
  for (let i = at + 1; i < rows.length; i++) {
    const c = continuation(i);
    if (c !== null) {
      opts.at(-1)!.more.push(c);
      last = i;
      continue;
    }
    const s = sibling(i);
    if (s) {
      opts.push({ row: i, key: s.key, label: s.label, more: [] });
      last = i;
      continue;
    }
    break;
  }
  if (opts.length < 2) return null;
  // A finished turn's footer under the cursor row: the turn ended, nothing is asking.
  if (rows.slice(at + 1).some((r) => TURN_DONE.test(r))) return null;
  // Numbered menus count 1, 2, 3… in order.
  if (numbered && !opts.every((o, i) => Number(o.key) === i + 1)) return null;
  // The menu ends near the bottom: only a footer or hints below it.
  const below = rows.slice(last + 1).filter((r) => r.trim() && !CHROME.test(r.trim()));
  if (below.length > NEAR_END) return null;
  const cursor = opts.findIndex((o) => o.row === at);
  // Devin's permission menu draws its scope on the cursor row (`Allow ← ▓ → Once Exec(gh issue)`): each segment
  // is an option ←→ reaches, the rows under it the plain ones ↑↓ reaches — positions go on `grid`.
  const scope = scopeRow(cur.text);
  if (scope) {
    const rest = opts.filter((o) => o.row !== at);
    const options = [
      ...scope.labels.map((label) => ({ key: null as string | null, label, description: null })),
      ...rest.map((o) => ({ key: o.key, label: o.label, description: o.more.length ? flat(o.more.join(' ')) : null })),
    ];
    return {
      options: options.map((o, i) => ({ ...o, key: o.key ?? String(i + 1) })),
      cursor: scope.cursor,
      first: opts[0]!.row,
      last,
      grid: {
        cursor: { row: 0, col: scope.cursor },
        options: [...scope.labels.map((_, col) => ({ row: 0, col })), ...rest.map((o) => ({ row: o.row - at, col: 0 }))],
      },
    };
  }
  return {
    options: opts.map((o, i) => ({ key: o.key ?? String(i + 1), label: o.label, description: o.more.length ? flat(o.more.join(' ')) : null })),
    cursor,
    first: opts[0]!.row,
    last,
  };
}

/** The paragraphs above `row` (blank-row separated, chrome skipped), nearest first, at most `max`. */
function paragraphsAbove(rows: string[], row: number, max = 6): string[] {
  const out: string[] = [];
  let cur: string[] = [];
  for (let i = row - 1; i >= 0 && out.length < max; i--) {
    const t = rows[i]!.trim();
    if (!t || CHROME.test(t)) {
      if (cur.length) out.push(flat(cur.join(' ')));
      cur = [];
      continue;
    }
    cur.unshift(t.replace(/^[│┃|]\s*|\s*[│┃|]$/g, ''));
  }
  if (cur.length && out.length < max) out.push(flat(cur.join(' ')));
  return out;
}

/** The question above a menu: the nearest paragraph with a `?` (just its question sentence), else the nearest one. */
function questionAbove(rows: string[], row: number): string | null {
  const paras = paragraphsAbove(rows, row);
  const withQ = paras.find((p) => p.includes('?'));
  if (withQ) {
    // The sentence that ends in `?`, with what leads into it on the same sentence ("Quick safety check: Is this …?").
    const m = /(?:^|[.!]\s+)([^.!?]*\?)/.exec(withQ);
    return flat(m ? m[1]! : withQ);
  }
  return paras[0] ?? null;
}

// ---- Known prompts --------------------------------------------------------------------------------------------------

const TRUST = /trust this folder|trust the files in this folder|trust the authors of this directory|quick safety check: is this a project you created/i;
const HOOKS = /\bhooks? (?:is|are) new or changed\b|hooks need review/i;
const PERMISSION = /do you want to (proceed|make this edit|create|allow|run|fetch)\b|requires approval|running command/i;

/** The command or path a Claude Code permission menu shows between its dashed rules, else the row under its title. */
function permissionDetail(rows: string[], first: number): string | null {
  const ruled: number[] = [];
  for (let i = first - 1; i >= 0; i--) if (/^\s*╌{6,}\s*$/.test(rows[i]!)) ruled.push(i);
  if (ruled.length >= 2) {
    const [end, start] = [ruled[0]!, ruled[1]!];
    const text = rows.slice(start + 1, end).map((r) => r.trim()).filter(Boolean).join('\n');
    if (text) return text;
  }
  return null;
}

/** The one-line description a Claude Code permission menu puts above its command ("Delete build cache and …"). */
function permissionSummary(rows: string[], first: number): string | null {
  const ruled: number[] = [];
  for (let i = first - 1; i >= 0; i--) if (/^\s*╌{6,}\s*$/.test(rows[i]!)) ruled.push(i);
  // The upper of the two rules around the command; the summary is just above it.
  const top = ruled.length >= 2 ? ruled[1]! : null;
  if (top === null) return null;
  // Skipping the "Tip:" line Claude Code adds, and the title row.
  for (let j = top - 1; j >= 0 && j > top - 4; j--) {
    const t = rows[j]!.trim();
    if (t && !/^tip:/i.test(t) && !/^(bash command|edit file|create file|write file|fetch|web search|read file)$/i.test(t)) return t;
  }
  return null;
}

/** What kind of permission it asks for, from its title row ("Bash command", "Edit file", Devin's "Running command"…). */
function permissionTool(rows: string[], first: number): string | null {
  for (let i = first - 1; i >= Math.max(0, first - 25); i--) {
    const t = rows[i]!.trim();
    if (/^(bash command|edit file|create file|write file|read file|fetch|web search|notebook edit)$/i.test(t)) return t.toLowerCase();
    // Devin titles its command permission "● Running command".
    if (/^running command$/i.test(t.replace(/^[●○◉*·›>-]\s*/, ''))) return 'running command';
  }
  return null;
}

// ---- Destructive ----------------------------------------------------------------------------------------------------

const DANGER: [RegExp, string][] = [
  [/\brm\s+-[a-z]*[rf]|\brm\s+[^\s|&;]+/i, 'Deletes files'],
  [/\b(delete|deleting|remove all|destroy|wipe|erase|purge)\b/i, 'Deletes something'],
  [/\bdrop\s+(table|database|schema)\b|\btruncate\b/i, 'Drops data'],
  [/--force\b|\bpush\s+-f\b|\bforce[- ]push|\bforce\b/i, 'Uses force'],
  [/\breset\s+--hard\b|\bclean\s+-[a-z]*f/i, 'Throws away changes'],
  [/\boverwrit/i, 'Overwrites something'],
  [/\b(password|passphrase|credential|secret|api[ _-]?key|access token|private key|ssh key)\b|\btoken\b/i, 'Asks about credentials'],
  [/\bsudo\b|\bchmod\b|\bchown\b/i, 'Changes system permissions'],
];

/** Whether answering looks risky, and why. Permission menus and folder trust always count: they let an agent act. */
export function dangerOf(text: string, known: ParsedScreen['known'], tool: string | null = null): string | null {
  for (const [re, why] of DANGER) if (re.test(text)) return why;
  if (known === 'permission') return tool === 'bash command' || tool === 'running command' ? 'Lets the agent run a command' : 'Lets the agent act';
  if (known === 'trust') return 'Lets the agent read, edit and run files in this folder';
  if (known === 'hooks') return 'Hooks can run outside the sandbox';
  return null;
}

// ---- The parser -----------------------------------------------------------------------------------------------------

const fingerprintOf = (kind: string, question: string | null, options: { label: string }[], screen: string) =>
  createHash('sha1')
    .update([kind, question ?? '', ...options.map((o) => o.label), kind === 'unknown' ? screen : ''].join('\u0000'))
    .digest('hex')
    .slice(0, 16);

/** Whether the screen's last rows show an agent mid-turn (spinner, running tool, "esc to interrupt"): never a prompt. */
function isBusy(rows: string[]): boolean {
  return rows.filter((r) => r.trim()).slice(-BUSY_ROWS).some((r) => BUSY.test(r.trim()));
}

/** The prompt on a stuck agent's screen: a menu, a y/n question, or `unknown`. */
export function parseScreen(screen: string): ParsedScreen {
  const rows = tailRows(screen);
  const tail = screenTail(screen);
  const busy = isBusy(rows);
  const menu = busy ? null : findMenu(rows);
  if (menu) {
    const above = rows.slice(Math.max(0, menu.first - 30), menu.first).join('\n');
    let known: ParsedScreen['known'] = null;
    let question = questionAbove(rows, menu.first);
    let detail: string | null = null;
    let tool: string | null = null;
    if (HOOKS.test(above)) {
      known = 'hooks';
      const n = /(\d+)\s+hooks?\s+(?:is|are)\s+new or changed/i.exec(above)?.[1];
      question = `Codex found ${n ? `${n} ` : ''}new or changed hooks. Trust them so they can run?`;
    } else if (TRUST.test(above) || menu.options.some((o) => TRUST.test(o.label))) {
      known = 'trust';
      const path = /^\s*(\/\S[^\n]*)$/m.exec(rows.slice(Math.max(0, menu.first - 30), menu.first).join('\n'))?.[1]?.trim() ?? null;
      detail = path;
      question = /codex/i.test(above) || /trust and continue/i.test(menu.options.map((o) => o.label).join(' ')) ? 'Trust this folder so Codex can work in it?' : 'Trust this folder so the agent can work in it?';
      if (/claude code/i.test(above)) question = 'Trust this folder so Claude Code can work in it?';
      if (/devin/i.test(above)) question = 'Trust this folder so Devin can work in it?';
    } else if (PERMISSION.test(above)) {
      known = 'permission';
      tool = permissionTool(rows, menu.first);
      detail = permissionDetail(rows, menu.first);
      // Devin shows the command under its "Running command" title ("│ $ gh …"), in the same paragraph.
      const para = paragraphsAbove(rows, menu.first)[0];
      if (detail == null && para && /running command/i.test(para)) {
        const cmd = para.replace(/running command\s*/i, '').replace(/^[●○◉*·›>-]\s*/, '').replace(/^\$\s*/, '').trim();
        if (cmd) detail = cmd;
      }
      const summary = permissionSummary(rows, menu.first);
      const verb = tool === 'bash command' || tool === 'running command' ? 'Run this command' : tool === 'edit file' ? 'Make this edit' : tool === 'create file' || tool === 'write file' ? 'Create this file' : tool === 'fetch' ? 'Fetch this page' : null;
      // Claude Code's own one-line summary reads as the question ("Delete build cache and force-push current branch?").
      question = summary ? `${summary.replace(/[.?]$/, '')}?` : verb ? `${verb}?` : (question ?? 'Allow this?');
    }
    const reason = dangerOf([above, ...menu.options.map((o) => `${o.label} ${o.description ?? ''}`), detail ?? ''].join('\n'), known, tool);
    return {
      kind: 'menu',
      question,
      detail,
      options: menu.options,
      cursor: menu.cursor,
      freeText: false,
      destructive: !!reason,
      reason,
      screen: tail,
      fingerprint: fingerprintOf('menu', question, menu.options, tail),
      known,
      busy: false,
      ...(menu.grid ? { grid: menu.grid } : {}),
    };
  }

  // A y/n question on the last non-blank row.
  const lastRow = [...rows].reverse().find((r) => r.trim()) ?? '';
  if (!busy && YESNO.test(lastRow)) {
    const asked = flat(lastRow.replace(YESNO, ''));
    // Context from the rows just above it ("Need to install the following packages: cowsay@1.6.0").
    const idx = rows.lastIndexOf(lastRow);
    const ctx = rows.slice(Math.max(0, idx - 3), idx).map((r) => r.trim()).filter((r) => r && !CHROME.test(r));
    const question = /[?:]$/.test(asked) ? asked.replace(/:$/, '?') : `${asked}?`;
    const detail = ctx.length ? ctx.join('\n') : null;
    const options = [
      { key: 'y', label: 'Yes', description: null },
      { key: 'n', label: 'No', description: null },
    ];
    const reason = dangerOf(`${asked}\n${detail ?? ''}`, null);
    return { kind: 'yesno', question, detail, options, cursor: 0, freeText: false, destructive: !!reason, reason, screen: tail, fingerprint: fingerprintOf('yesno', question, options, tail), known: null, busy: false };
  }

  // A busy screen's text is the agent's own work (a command it runs), not something to decide: never flagged.
  const reason = busy ? null : dangerOf(rows.slice(-6).join('\n'), null);
  return { kind: 'unknown', question: null, detail: null, options: [], cursor: 0, freeText: true, destructive: !!reason, reason, screen: tail, fingerprint: fingerprintOf('unknown', null, [], tail), known: null, busy };
}

/** The prompt's id: its pane and fingerprint, so one stuck prompt is one card. */
export const screenPromptId = (paneId: string, fingerprint: string) => `sp_${createHash('sha1').update(`${paneId}|${fingerprint}`).digest('hex').slice(0, 12)}`;

/** One answer as herdr input: keys (`pane.send_keys`) or literal text (`pane.send_text`), in order. */
export type ScreenInput = { keys: string[] } | { text: string };

/**
 * What to type to answer `p` (as now on screen) with option `option` or `text`: arrows from the cursor to the option
 * and Enter (a menu), `y`/`n` and Enter (y/n), or the text and Enter. Throws a plain message when the answer doesn't fit.
 */
export function inputFor(p: ParsedScreen, answer: { option?: number; text?: string }): ScreenInput[] {
  if (typeof answer.text === 'string') {
    const t = answer.text.replace(/\r?\n/g, ' ').trim();
    if (!t) throw new Error('type something to send');
    if (!p.freeText) throw new Error('this prompt takes one of its options, not text');
    return [{ text: t }, { keys: ['enter'] }];
  }
  const i = answer.option;
  if (typeof i !== 'number' || !Number.isInteger(i) || i < 0 || i >= p.options.length) throw new Error('no such option');
  if (p.kind === 'yesno') return [{ text: p.options[i]!.key }, { keys: ['enter'] }];
  if (p.grid) {
    // Not a column: ↑↓ between rows and ←→ between the cursor row's scopes (Devin's permission menu).
    const want = p.grid.options[i]!;
    const down = want.row - p.grid.cursor.row;
    const right = want.row === 0 && p.grid.cursor.row === 0 ? want.col - p.grid.cursor.col : 0;
    const keys = [
      ...Array<string>(Math.max(0, -down)).fill('up'),
      ...Array<string>(Math.max(0, down)).fill('down'),
      ...Array<string>(Math.max(0, -right)).fill('left'),
      ...Array<string>(Math.max(0, right)).fill('right'),
      'enter',
    ];
    return [{ keys }];
  }
  const d = i - p.cursor;
  return [{ keys: [...Array<string>(Math.abs(d)).fill(d > 0 ? 'down' : 'up'), 'enter'] }];
}

/** `ParsedScreen` as the wire's `ScreenPrompt` for a pane. */
export function toScreenPrompt(paneId: string, p: ParsedScreen, at: number, agent: string | null): ScreenPrompt {
  return {
    id: screenPromptId(paneId, p.fingerprint),
    paneId,
    kind: p.kind,
    question: p.question,
    detail: p.detail,
    options: p.options,
    freeText: p.freeText,
    destructive: p.destructive,
    reason: p.reason,
    screen: p.screen,
    agent,
    at,
  };
}
