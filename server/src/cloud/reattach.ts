/**
 * Mirror reattach: when a cloud Session's mirror pane loses its `instabox ssh` (the Mac slept, the network reset), put
 * it back by itself, and never type into anything but the bare shell prompt the drop left behind.
 *
 * The box and its Claude Code keep running through a drop, and Messages reach the box over exec (`prompt.ts`), so this
 * is about the visible tab and what the Session's card says. Every `tickMs` (5 s), per pane stamped
 * `shephrd_runner=cloud` + `shephrd_box`:
 *
 * 1. **Foreground** (`herdr/client.ts` `paneProcessInfo`, classified by `foreground`): `attached` (ssh / instabox in
 *    the foreground), `stray` (that ssh, but to another tmux session than `TMUX_SESSION`: `detached`, never typed
 *    into, and "type exit" said), `shell` (the foreground process group is the pane's login shell alone: the mirror dropped),
 *    `busy` (anything else: you ran something in the tab) or `unknown` (herdr gave nothing to go on; wait).
 * 2. **Box** (dropped panes only): one provider `list` per `boxCheckMs` (30 s), which never wakes a box. Running → go on.
 *    Paused or stopped → `paused`, deleted → `deleted`: nothing is typed, and the Session's card says so.
 * 3. **Screen** (`readDrop`): the pane's last lines must be an ssh disconnect message followed by exactly one line (the
 *    prompt the drop left), or our own failed attach line, its output, and that same prompt again, and must be
 *    unchanged for `settleMs`. Anything else, such as a command you ran since, means the tab is yours: `detached`,
 *    with a Reconnect action, and nothing typed.
 * 4. **Attach** (`type`): the foreground is read once more, then Ctrl+C is sent twice. On an empty prompt line each
 *    one draws a fresh prompt, so the two last lines of the screen being the same prompt proves the line is empty
 *    (anything typed on it, mouse-report junk included, is cleared and shows as a difference). Then the fixed attach
 *    line (`attachLine(boxId)`: the provider's argv for `ATTACH_COMMAND`, never anything from a pane, a box or a
 *    request) is typed in one send, and Enter is pressed once the whole line shows echoed at the end of the last line
 *    (the prompt before it is whatever the shell draws, not compared). If it never shows, Ctrl+U clears it,
 *    nothing runs, and the next attempt follows the backoff. The prompts those clean-ups redraw are read as one prompt
 *    (`readDrop`), so a failed attempt never turns the tab `detached`.
 *
 * A `detached` tab is not abandoned. One with a foreground process (`busy`) is never typed into: its link says so and
 * offers Reconnect. One at its shell with text on the screen waits `detachedGraceMs` (60 s) unchanged, then goes through
 * the same Attach step on the same backoff, which clears the line first; its link says when and which attempt.
 * Every pass that makes no attempt says why (`skip`: logged on a change, again every minute, and a WARNING once the pane
 * is down a minute with 0 attempts), and a pane herdr can't classify is escalated too. The waits that could last for
 * ever (the prompt isn't drawn, the screen never stops changing) end after `waitDeadlineMs` (90 s) in a forced attempt,
 * through the same Attach step, so the line is proven empty first.
 *
 * **What a drop leaves on the screen** (`screenLines`): the remote tmux's terminal modes outlive a dropped ssh. Mouse
 * tracking makes every wheel scroll type a report (`65;60;20M`) at the prompt, wrapped across rows on a narrow screen;
 * its scroll region pins its status row (`[agent] 0:bash* … "title" 00:41 16-Dec-26`) under every prompt drawn after.
 * Every read leaves both out. The attach line resets those modes after ssh as well as before (`session.ts`
 * `attachLine`), so a drop under it leaves a clean prompt; the reading is for tabs that dropped before that.
 *
 * **Reset tab**: after `RESET_AFTER` (5) attempts in a row that typed nothing, the link says so with `canReset`, and
 * Reconnect with `fresh` (`?fresh=1`) clears the pane's screen (herdr `pane.clear`) before the same Attach step.
 * Reconnect resolves only when the attach line ran; anything else is a `ReattachError` saying why.
 *
 * Backoff, no cap: after attempt n the next waits `backoffMs[n-1]` (5 s, 15 s, 30 s, 1 min, 2 min, the last repeating), for as long as
 * the box runs, so every outage heals without a click and nothing asks the user to act. A box seen paused or stopped
 * starts the attempts over for when it runs again. The count starts over once a pane has stayed attached for `resetMs`
 * (10 min), so a box that keeps dropping is retried at the slow end of the backoff.
 *
 * CPU watchdog (`watchCpu`): every mirror pane is sampled every 30 s (cumulative CPU of its shell and foreground
 * processes, reaped children included, `cpu.ts`). Above 50% of a CPU for 3 min it trips: held `detached`, never typed
 * into (not by the pass, not by Reconnect), reported to the Workspace agent at once (`onEscalate`, kind `cpu`), and
 * stopped: SIGTERM to its foreground processes and SIGINT to its shell (what Ctrl+C does, which ends a loop run at the
 * prompt; an interactive shell survives it), then from 30 s on SIGKILL to the foreground processes on every hot
 * sample. The pane's own shell is never killed: it is the Session's tab. 10 min after the heat began Shephrd gives up,
 * says so once, and sends nothing more. The first cool sample releases it.
 * A foreground of `instabox ssh` does not clear the heat: a reconnect loop shows exactly that, with a new ssh every
 * round. Only a real attachment does, the same mirror ssh alive in two samples running, whatever its CPU.
 *
 * Escalation (`onEscalate`, never a user card): a pane down for `escalateAfterMs` (15 min) with its box running is
 * reported once per episode so the Workspace agent can look into it; a deleted box is reported once, so the agent can
 * close the Session. `detached` is only the link's state, and has no card.
 */
import type { CloudLink, CloudLinkState } from '@shephrd/shared';
import type { PaneProcessInfo } from '../herdr/client.ts';
import { TMUX_SESSION } from './prework.ts';
import type { Box, BoxProvider } from './provider.ts';
import { redact } from './secrets.ts';

/** A mirror pane and the box it shows. */
export interface MirrorPane {
  paneId: string;
  boxId: string;
}

/**
 * What a pane's terminal is running, as far as reattaching goes. `stray`: an ssh to this pane's box, but to a tmux
 * session other than the agent's (`TMUX_SESSION`), such as one an attach line corrupted by mouse junk opened.
 */
export type Foreground = 'attached' | 'stray' | 'shell' | 'busy' | 'unknown';

const base = (s: string | null | undefined) => (s ?? '').split('/').pop() ?? '';
/** Login and interactive shells a herdr pane starts (`-zsh`, `zsh`, `/bin/bash`). */
const SHELL_RE = /^-?(zsh|bash|fish|sh|dash|ksh|tcsh|csh)$/;

const cmdOf = (p: { cmdline?: string | null; argv?: string[] | null }) => p.cmdline ?? (p.argv ?? []).join(' ');
/** The session a `tmux new-session … -s <name>` on an ssh command line names; null when it names none. */
export const tmuxSession = (cmd: string): string | null => /\btmux\s+new-session\b.*?\s-s\s+'?([^\s']+)/.exec(cmd)?.[1] ?? null;

/**
 * Classify `pane.process_info`. `shell` needs every signal to agree: the foreground process group is the pane's own
 * shell, the only foreground process is that shell, and it is a shell by name. One process short of that is `busy`.
 */
export function foreground(info: PaneProcessInfo | null | undefined, boxId: string): Foreground {
  const procs = info?.foreground_processes ?? [];
  const shell = info?.shell_pid ?? null;
  if (!info || shell === null || !procs.length) return 'unknown';
  const others = procs.filter((p) => p.pid !== shell);
  if (!others.length) {
    const p = procs[0]!;
    const group = info.foreground_process_group_id ?? null;
    return procs.length === 1 && group === shell && SHELL_RE.test(base(p.argv0) || p.name) ? 'shell' : 'unknown';
  }
  // The mirror runs `tmux new-session -A -s agent`. One naming another session is attached to the box but not to the
  // agent: `-A` made that session up. A command line that names no session is read as before, attached.
  const mirrors = others.filter((p) => isMirror(p, boxId));
  if (!mirrors.length) return 'busy';
  const sessions = mirrors.map((p) => tmuxSession(cmdOf(p)));
  return sessions.every((n) => n !== null && n !== TMUX_SESSION) ? 'stray' : 'attached';
}

/**
 * Whether a foreground process is this box's mirror. `instabox ssh` execs the system ssh (`… <box>@ssh.instabox.sh
 * …`); either one in the foreground, naming this box, is the mirror. An ssh to anywhere else, another box included, is
 * something you ran.
 */
const isMirror = (p: { name: string; argv0?: string | null; cmdline?: string | null; argv?: string[] | null }, boxId: string) => {
  const name = base(p.argv0) || p.name;
  return (name === 'ssh' || name === 'instabox') && cmdOf(p).includes(boxId);
};

/** The pids of this box's mirror processes in the pane's foreground (`isMirror`), never its shell. */
export function mirrorPids(info: PaneProcessInfo | null | undefined, boxId: string): number[] {
  return (info?.foreground_processes ?? []).filter((p) => p.pid !== info?.shell_pid && isMirror(p, boxId)).map((p) => p.pid);
}

/** What ssh (or the network) prints when a session is cut, anywhere on a line: the old TUI's text may sit beside it. */
export const DROP_RE = /Connection to \S+ closed|closed by remote host|client_loop: send disconnect|Read from remote host \S+|Timeout, server \S+ not responding|ssh: connect to host \S+|ssh: Could not resolve hostname/;

/** A prompt's letters and digits: its status glyphs change (`ツ` → `✖` after a failed command), these don't. */
const skeleton = (s: string) => s.replace(/[^A-Za-z0-9]+/g, '');
/**
 * Whether `line` is the bare `prompt` and nothing more: the same letters and digits, and no longer than a changed
 * glyph explains. Typed punctuation (`!!`, `./`) has no letters, so the length is what catches it.
 */
const isPrompt = (line: string, prompt: string) => skeleton(line) === skeleton(prompt) && Math.abs(line.length - prompt.length) <= 1;

/**
 * Mouse reports (`65;60;20M`, SGR form) a terminal left in mouse-tracking mode types at the prompt on every mouse move:
 * a dropped ssh doesn't undo the remote tmux's mouse mode. They are the terminal's noise, never something a person
 * typed, so reading the screen leaves them out; `attachLine` resets the mode before ssh starts.
 */
export const stripMouseReports = (s: string) => s.replace(/(?:\x1b?\[<)?\d{1,4};\d{1,4};\d{1,4}[Mm]/g, '');
const MOUSE_REPORT = /\d{1,4};\d{1,4};\d{1,4}[Mm]/;

/**
 * tmux's default status row (`[agent] 0:bash*  "title" 00:41 16-Dec-26`). A dropped ssh leaves it pinned under the
 * prompt (tmux's scroll region is never reset), whole on a line of its own or as its right-hand part beside a prompt
 * drawn over it. It is the remote's last frame, never something typed, so reading the screen leaves it out.
 */
const TMUX_STATUS_RIGHT = /\s{2,}"[^"]*" \d{2}:\d{2} \d{2}-[A-Z][a-z]{2}-\d{2}\s*$/;
const TMUX_STATUS_LEFT = /^\[[^\]\s]+\](?: +\d+:\S+)+\s*$/;
export const stripTmuxStatus = (line: string) => {
  const rest = line.replace(TMUX_STATUS_RIGHT, '');
  return TMUX_STATUS_LEFT.test(rest) ? '' : rest;
};

/**
 * A screen as the lines the checks read: mouse reports a narrow screen wrapped onto the next row joined back first,
 * then reports, the tmux status row and a trailing `^C` left out, blank lines dropped.
 */
export function screenLines(screen: string): string[] {
  const rows: string[] = [];
  for (const row of screen.split('\n')) {
    const prev = rows.at(-1);
    if (prev !== undefined && MOUSE_REPORT.test(prev) && /[\d;]$/.test(prev) && /^[\d;]*[Mm]/.test(row)) rows[rows.length - 1] = prev + row;
    else rows.push(row);
  }
  return rows.map((l) => stripTmuxStatus(stripMouseReports(l).trimEnd()).replace(/\^C\s*$/, '').trimEnd()).filter((l) => l.trim());
}

export interface DropReading {
  /** The pane sits at the bare prompt a drop (or our own failed attach) left: typing the attach line is safe. */
  safe: boolean;
  /** Not safe, but only because the prompt isn't drawn yet: look again rather than hand the tab to the user. */
  wait: boolean;
  /** Why not, in the user's words; '' when safe. */
  why: string;
  /** The lines the verdict rests on. Two readings `settleMs` apart must give the same tail before anything is typed. */
  tail: string;
}

const YOURS = 'Something was typed or run in this tab after the connection dropped, so Shephrd left it alone.';

/**
 * Read a dropped pane's screen. Safe only when its end is one of:
 * - an ssh disconnect line (`DROP_RE`), then exactly one line, the prompt (the drop itself); or
 * - our attach line, its output, and a last line that is the very prompt the attach line was typed at, with no other
 *   prompt in between (an attach that failed: the network wasn't back yet).
 * The line after a drop is whatever the shell shows: its prompt, or text left on it. Which one is not decided here:
 * `type` clears the line and reads the prompt fresh before it types anything.
 */
export function readDrop(screen: string, attachLine: string): DropReading {
  const lines = screenLines(screen);
  // Our own Ctrl+C / Ctrl+U clean-ups (`freshPrompt`, a refused line) leave the same bare prompt drawn again and again:
  // those repeats are one prompt, not commands you ran, or a failed attempt would hand the tab over for good.
  while (lines.length > 1 && skeleton(lines.at(-1)!) && !DROP_RE.test(lines.at(-1)!) && isPrompt(lines.at(-2)!, lines.at(-1)!)) lines.splice(-2, 1);
  const no = (why: string, wait = false): DropReading => ({ safe: false, wait, why, tail: lines.slice(-4).join('\n') });
  if (!lines.length) return no('The tab is blank.', true);
  const end = lines.length - 1;
  const last = lines[end]!;
  let attach = -1;
  let drop = -1;
  for (let i = end; i >= 0 && (attach < 0 || drop < 0); i--) {
    if (attach < 0 && lines[i]!.includes(attachLine)) attach = i;
    if (drop < 0 && DROP_RE.test(lines[i]!)) drop = i;
  }
  if (attach === end) return no('The attach command is still on the prompt line.', true);
  if (attach > drop) {
    // Our own attach line, then whatever it printed. The text before it on that line is the bare prompt.
    const at = lines[attach]!;
    const bare = at.slice(0, at.indexOf(attachLine)).trimEnd();
    const sk = skeleton(bare);
    if (!sk) return no("Shephrd can't tell this shell's prompt from typed text, so it left the tab alone.");
    if (!isPrompt(last, bare)) return no(YOURS);
    for (let i = attach + 1; i < end; i++) if (skeleton(lines[i]!).startsWith(sk)) return no(YOURS);
    return { safe: true, wait: false, why: '', tail: lines.slice(attach).join('\n') };
  }
  if (drop < 0) return no(YOURS);
  // The disconnect message is the last thing printed: the prompt comes next.
  if (drop === end) return no('Waiting for the shell prompt.', true);
  // One line after the message, no more: a command you ran since would add its own line (and a prompt of two lines
  // can't be told from one, so such a shell gets Reconnect instead).
  if (end - drop > 1) return no(YOURS);
  return { safe: true, wait: false, why: '', tail: lines.slice(drop).join('\n') };
}

/**
 * Whether the last line of the screen ends with the whole of `typed`, looked for a few times while the echo catches up,
 * and what precedes it reads as a prompt: the one the empty line showed, or anything ending in a prompt sigil (`$`, `%`,
 * `❯`, a clock's `]`), never a word that someone typed. */
export async function echoed(readScreen: () => Promise<string>, typed: string, prompt: string, tries = 20, gapMs = 150): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    const last = screenLines(await readScreen().catch(() => '')).at(-1);
    if (last?.endsWith(typed)) {
      const bare = last.slice(0, last.length - typed.length).trimEnd();
      if (isPrompt(bare, prompt) || (bare && !/[A-Za-z0-9]$/.test(bare))) return true;
    }
    await new Promise((r) => setTimeout(r, gapMs));
  }
  return false;
}

/** The herdr calls reattaching needs. `session.ts` passes the real client; tests pass a fake terminal. */
export interface ReattachHerdr {
  processInfo(paneId: string): Promise<PaneProcessInfo>;
  /** The pane's last lines, unwrapped. */
  readScreen(paneId: string): Promise<string>;
  sendText(paneId: string, text: string): Promise<void>;
  sendKeys(paneId: string, keys: string[]): Promise<void>;
  /** herdr `pane.clear`: wipe the pane's screen and scrollback (the Reset tab action). The shell keeps running. */
  clear?(paneId: string): Promise<void>;
  /**
   * Types a standalone reset of the terminal's mouse and paste modes into a pane at its shell prompt, then clears it
   * (`resetPaneModes`). Run before the prompt is read, so mouse reports can't corrupt it or the attach line.
   */
  resetModes?(paneId: string): Promise<void>;
}

export interface ReattachDeps {
  herdr: ReattachHerdr;
  provider: Pick<BoxProvider, 'list'>;
  /**
   * Every mirror pane right now (stamped `shephrd_runner=cloud` + `shephrd_box`), Sessions and Workers; null when
   * herdr has given no snapshot (nothing is done, and nothing known about a pane is forgotten).
   */
  panes(): MirrorPane[] | null | Promise<MirrorPane[] | null>;
  /** The one line ever typed: the provider's attach argv for this box, shell-quoted. Built from the box id alone. */
  attachLine(boxId: string): string;
  /** A pane's link changed (dropped, paused, reconnected, …): republish the state. */
  onChange?(paneId: string): void;
  /** The pane's screen while it is attached, at most every `screenMs`: kept as the last thing the tab can still show after a drop. */
  onScreen?(boxId: string, text: string): void;
  /** A dropped pane is attached again: herdr's agent state for it can be reported afresh. */
  onAttached?(paneId: string): void;
  /** A pane that cannot be put back by itself: told once per episode (`stuck`) or once (`deleted`) to the Workspace agent. */
  onEscalate?(e: MirrorEscalation): void;
  /** How long a pane with a running box may stay down before it is escalated (15 min). */
  escalateAfterMs?: number;
  now?: () => number;
  tickMs?: number;
  /** The least time between two reads of an attached pane's screen for `onScreen` (20 s). */
  screenMs?: number;
  /** The wait after each Ctrl+C for the shell to redraw its prompt (250 ms). */
  cancelGapMs?: number;
  /** How long a safe screen must stay unchanged before the attach line is typed (4 s). */
  settleMs?: number;
  /** The wait after attempt n is `backoffMs[n-1]` (the last one repeats). */
  backoffMs?: number[];
  /** A pane attached this long has recovered: its attempt count starts over (10 min). */
  resetMs?: number;
  /**
   * The longest a down pane may sit in a wait with no attempt (a blank or still-drawing screen, an ever-changing
   * tail) before Shephrd forces an attempt: the same `type` as any retry, so the prompt line is still proven empty
   * before anything is typed (90 s).
   */
  waitDeadlineMs?: number;
  /** How long a pane never yet seen attached may sit at a shell with no drop on screen before it is `detached` (60 s). */
  openGraceMs?: number;
  /**
   * How long a dropped tab with text on it (not a bare prompt) must sit unchanged before Shephrd clears the line and
   * types the attach line itself (60 s). A tab with a foreground process is never typed into, whatever this says.
   */
  detachedGraceMs?: number;
  /** The longest one pane's check may take before the pass moves on, so one hung herdr or Instabox call can't stall every tab (30 s). */
  paneTimeoutMs?: number;
  /** The least time between two provider lists (30 s, the bridge's own idle check: a paused box is the normal idle state). */
  boxCheckMs?: number;
  /**
   * Cumulative CPU seconds a process has used, null when it is gone or unreadable (`cpu.ts`). Without it the CPU
   * watchdog is off. Every mirror pane is sampled (a few `ps`-sized reads per 30 s).
   */
  cpuSeconds?: (pid: number) => Promise<number | null>;
  /** The least time between two CPU samples of one pane (30 s). */
  cpuSampleMs?: number;
  /** One sample is hot above this share of one CPU, in percent (50). */
  cpuHotPercent?: number;
  /** How long every sample must stay hot before the pane is held as `detached`, reported and stopped (3 min). */
  cpuHotMs?: number;
  /** Signal one of the pane's processes (`cpu.ts` `signalProcess`); false when it is gone. Without it nothing is stopped. */
  signal?: (pid: number, signal: 'SIGTERM' | 'SIGKILL' | 'SIGINT') => boolean;
  /** After the SIGTERM, how long before SIGKILL (30 s). */
  cpuKillGraceMs?: number;
  /** From the first hot sample, when Shephrd stops signalling and gives up (10 min). */
  cpuGiveUpMs?: number;
}

export interface MirrorEscalation {
  paneId: string;
  boxId: string;
  /** `cpu`: something in the tab burned CPU for minutes; said once when it trips and once if Shephrd gives up. */
  kind: 'stuck' | 'deleted' | 'cpu';
  /** What the link says, and for `stuck` how long it has been down. */
  detail: string;
  attempts: number;
}

/** A refused Reconnect: `status` is the HTTP status, `message` says what to do instead. */
export class ReattachError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

interface Watch {
  boxId: string;
  link: CloudLink | null;
  /** Attach lines typed since the pane last stayed attached for `resetMs`. */
  attempts: number;
  /** No attach before this time (the backoff). */
  nextAt: number;
  /** The last safe reading's tail and when it was first seen. */
  tail: string | null;
  tailAt: number;
  attachedSince: number | null;
  /** When this pane was first looked at, and whether it has been seen attached since. */
  firstSeenAt: number;
  everAttached: boolean;
  /** When an attached screen was last handed to `onScreen`. */
  screenAt: number;
  /** When the attach line was last typed. */
  typedAt: number;
  /** Attempts in a row that typed nothing (the prompt line couldn't be shown empty, or the line never echoed). */
  blank: number;
  /** When this episode began (down with its box running); null while attached or while the box is down. */
  downSince: number | null;
  /** This episode, or the deletion, was already reported. */
  escalated: boolean;
  /** Why the last pass made no attempt, when it had a reason (`skip`): said in the escalation, logged once per change. */
  skipped: string;
  /** When the current wait with no attempt began (blank screen, prompt not drawn, tail still changing); null when not waiting. */
  waitSince: number | null;
  /** When `skip` last wrote a line for this pane, and when it last warned of 0 attempts. */
  skipLogAt: number;
  warnAt: number;
  /** When herdr first gave nothing to go on for this pane; null while it can say. */
  unknownSince: number | null;
  /** The last CPU sample: when, the cumulative CPU seconds of each process of the pane's shell and foreground, and the mirror ssh pids in front. */
  cpu: { at: number; secs: Map<number, number>; mirror: number[] } | null;
  /** Since when every CPU sample has been hot; null while the last one was not. */
  hotSince: number | null;
  /** The pane burned CPU for `cpuHotMs`: held `detached`, never typed into, until a sample is cool again. */
  hot: boolean;
  /** When it tripped and the SIGTERM went out; null while not hot. */
  termAt: number | null;
  /** Shephrd stopped signalling this hot episode and said so. */
  gaveUp: boolean;
}

export const DEFAULT_BACKOFF_MS = [5_000, 15_000, 30_000, 60_000, 120_000];
const ESCALATE_AFTER_MS = 900_000;
/** A wait with no attempt (blank screen, prompt not drawn, tail still changing) ends in a forced attempt after this. */
const WAIT_DEADLINE_MS = 90_000;
/** The same skip reason is written again this often, and a pane down this long with 0 attempts warns (again every 5 min). */
const SKIP_RELOG_MS = 60_000;
const NO_ATTEMPT_WARN_MS = 60_000;
const WARN_RELOG_MS = 300_000;
/** The least time between an attach line and a Reconnect typing another. */
const RECONNECT_GAP_MS = 10_000;
/** After this many attempts in a row that typed nothing, the link offers Reset tab (`canReset`). */
export const RESET_AFTER = 5;
/** How many times `type` resets the terminal's modes and reads the prompt again before it gives up on this attempt. */
const RESET_TRIES = 2;
/** A mouse report as it lands on a prompt (`65;60;20M`, `35;62;21m`): three numbers and M. */
const MOUSE_JUNK_RE = /\d+;\d+;\d+[Mm]/;

/** What one attach attempt did (`type`). */
export type AttemptResult = 'typed' | 'not-empty' | 'not-echoed' | 'not-shell' | 'hot';

const HOT = 'Something in this tab has been using a lot of CPU for several minutes (a retry loop, perhaps), so Shephrd will not type into it and is stopping it. Once it stops, the tab reconnects by itself.';
const HOT_GAVE_UP = 'Something in this tab has been using a lot of CPU for 10 minutes and Shephrd could not stop it, so it gave up and will not type into the tab. Stop it (Ctrl+C) or close the tab.';
const PAUSED = 'Its cloud box is paused, so the tab is disconnected. Nothing is lost: send it a message to wake the box, and the tab reconnects by itself.';
const STRAY = "The tab is connected to its cloud box, but to a tmux session other than the agent's, so it shows an empty shell. Type exit in the tab and Shephrd reconnects it to the agent.";
const UNREADABLE = "Shephrd can't read the tab's prompt line (the screen holds what the dropped connection left), so nothing was typed. Reset tab clears the tab's screen and reconnects.";
const DELETED = 'Its cloud box was deleted (closed, or its 24-hour limit passed), so the tab has nothing to connect to. Work that was pushed is on GitHub; close the Session.';

export class MirrorReattach {
  private readonly deps: ReattachDeps;
  private readonly watches = new Map<string, Watch>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private boxes: Box[] | null = null;
  private boxesAt = Number.NEGATIVE_INFINITY;

  constructor(deps: ReattachDeps) {
    this.deps = deps;
  }

  private now() {
    return this.deps.now?.() ?? Date.now();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch((err) => console.error('[cloud] reattach:', redact((err as Error).message))), this.deps.tickMs ?? 5000);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** A mirror pane's link when it is anything but attached; null when attached (or not a mirror pane). */
  link(paneId: string): CloudLink | null {
    const w = this.watches.get(paneId);
    if (!w?.link) return null;
    // Progress is read live, not stored in the link: it changes with every attempt, and the apps show it as it is.
    const canReset = w.blank >= RESET_AFTER && (w.link.state === 'detached' || w.link.state === 'reconnecting');
    return { ...w.link, attempt: w.attempts, ...(w.nextAt > this.now() ? { nextAt: w.nextAt } : {}), ...(canReset ? { canReset, detail: `${w.link.detail} ${UNREADABLE}` } : {}) };
  }

  /** How many attach lines were typed into a pane since it last recovered. For tests and logs. */
  attempts(paneId: string): number {
    return this.watches.get(paneId)?.attempts ?? 0;
  }

  private watch(p: MirrorPane): Watch {
    let w = this.watches.get(p.paneId);
    if (!w || w.boxId !== p.boxId) {
      w = { boxId: p.boxId, link: null, attempts: 0, nextAt: 0, tail: null, tailAt: 0, attachedSince: null, firstSeenAt: this.now(), everAttached: false, typedAt: Number.NEGATIVE_INFINITY, blank: 0, downSince: null, escalated: false, skipped: '', waitSince: null, skipLogAt: Number.NEGATIVE_INFINITY, warnAt: Number.NEGATIVE_INFINITY, unknownSince: null, screenAt: Number.NEGATIVE_INFINITY, cpu: null, hotSince: null, hot: false, termAt: null, gaveUp: false };
      this.watches.set(p.paneId, w);
    }
    return w;
  }

  private set(paneId: string, w: Watch, state: CloudLinkState | null, detail = '') {
    const before = w.link;
    if (state === null) w.link = null;
    else if (before?.state === state && before.detail === detail) return;
    else w.link = { state, detail, canReconnect: state === 'detached', since: before?.state === state ? before.since : this.now() };
    if (before === null && w.link === null) return;
    this.deps.onChange?.(paneId);
  }

  /** The provider's boxes, read at most every `boxCheckMs`; null when the provider can't be reached. */
  private async listBoxes(fresh = false): Promise<Box[] | null> {
    const now = this.now();
    if (!fresh && now - this.boxesAt < (this.deps.boxCheckMs ?? 30_000)) return this.boxes;
    this.boxesAt = now;
    this.boxes = await this.deps.provider.list({ shephrd: '1' }).catch(() => null);
    return this.boxes;
  }

  /** One pass over every mirror pane. The timer calls it; tests call it directly. */
  async tick(): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    try {
      const panes = await this.within(Promise.resolve(this.deps.panes()), 'listing the mirror panes');
      if (!panes) return;
      const live = new Set(panes.map((p) => p.paneId));
      for (const id of [...this.watches.keys()]) if (!live.has(id)) this.watches.delete(id);
      for (const p of panes) {
        try {
          await this.within(this.tickOne(p, this.watch(p)), `checking ${p.paneId}`);
        } catch (err) {
          console.error(`[cloud] reattach ${p.paneId}:`, redact((err as Error).message));
        }
      }
    } finally {
      this.busy = false;
    }
  }

  /** `work`, or an error after `paneTimeoutMs`: a hung call must not hold `busy` (and every other tab) for good. */
  private within<T>(work: Promise<T>, what: string): Promise<T> {
    let t: NodeJS.Timeout;
    const limit = new Promise<never>((_, no) => {
      t = setTimeout(() => no(new Error(`timed out ${what}`)), this.deps.paneTimeoutMs ?? 30_000);
    });
    return Promise.race([work, limit]).finally(() => clearTimeout(t));
  }

  /** A pass that made no attempt with a reason: kept for the escalation and logged once per change, never silent. */
  private skip(p: MirrorPane, w: Watch, why: string) {
    const now = this.now();
    const mins = w.downSince === null ? 0 : Math.round((now - w.downSince) / 60_000);
    if (w.skipped !== why) {
      w.skipped = why;
      w.skipLogAt = now;
      console.error(`[cloud] reattach ${p.paneId}: no attempt: ${why}`);
    } else if (now - w.skipLogAt >= SKIP_RELOG_MS) {
      w.skipLogAt = now;
      console.error(`[cloud] reattach ${p.paneId}: still no attempt: ${why} (down ${mins} min, ${w.attempts} attempts)`);
    }
    // Down with nothing tried: loud, whatever the reason, so a stuck pane is never only a silent link.
    if (w.attempts === 0 && w.downSince !== null && now - w.downSince >= NO_ATTEMPT_WARN_MS && now - w.warnAt >= WARN_RELOG_MS) {
      w.warnAt = now;
      console.error(`[cloud] reattach ${p.paneId} (${p.boxId}): WARNING down ${mins} min with 0 attempts: ${why}`);
    }
  }

  /**
   * A pass that must wait (the prompt isn't drawn, the screen still changes) and makes no attempt: says why, and past
   * `waitDeadlineMs` forces one, after the backoff. It goes through `retry` and `type`, so the line is still proven
   * empty (Ctrl+C twice) before the attach line is typed, and nothing of the user's is ever run.
   */
  private async waiting(p: MirrorPane, w: Watch, why: string) {
    const now = this.now();
    w.waitSince ??= now;
    const limit = this.deps.waitDeadlineMs ?? WAIT_DEADLINE_MS;
    if (now - w.waitSince < limit || now < w.nextAt) return this.skip(p, w, why);
    console.error(`[cloud] reattach ${p.paneId}: waited ${Math.round((now - w.waitSince) / 1000)}s (${why}); forcing an attach attempt`);
    await this.retry(p, w);
  }

  /**
   * The CPU watchdog: whether this pane is held for burning CPU. Every pane is sampled every `cpuSampleMs` from the
   * cumulative CPU time of its shell and foreground processes (reaped children included, so a loop's short-lived ssh
   * runs count); `cpuHotMs` of samples all above `cpuHotPercent` of one CPU trips it (`trip`), and it holds until a
   * sample is cool. An `attached` foreground alone proves nothing: a reconnect loop is an ssh in front most of the time.
   * Only the same mirror ssh alive in two samples running is a real attachment, and that releases it.
   */
  private async watchCpu(p: MirrorPane, w: Watch, info: PaneProcessInfo | null, fg: Foreground): Promise<boolean> {
    const cpuSeconds = this.deps.cpuSeconds;
    if (!cpuSeconds || !info) return w.hot;
    const now = this.now();
    if (w.cpu && now - w.cpu.at < (this.deps.cpuSampleMs ?? 30_000)) return w.hot;
    const pids = [...new Set([info.shell_pid, ...(info.foreground_processes ?? []).map((x) => x.pid)].filter((x): x is number => typeof x === 'number'))];
    const secs = new Map<number, number>();
    for (const pid of pids) {
      const s = await cpuSeconds(pid).catch(() => null);
      if (s !== null) secs.set(pid, s);
    }
    const mirror = fg === 'attached' ? mirrorPids(info, p.boxId) : [];
    const prev = w.cpu;
    w.cpu = { at: now, secs, mirror };
    if (prev && mirror.some((pid) => prev.mirror.includes(pid))) return this.release(p, w, 'it is attached to its box again');
    if (!prev || now <= prev.at) return w.hot;
    // Only processes seen in both samples count: a short-lived child has no earlier reading, and its CPU shows in its
    // parent's reaped-children time once it ends.
    let used = 0;
    let seen = 0;
    for (const [pid, s] of secs) {
      const before = prev.secs.get(pid);
      if (before === undefined) continue;
      used += Math.max(0, s - before);
      seen++;
    }
    if (!seen) return w.hot;
    const percent = (used / ((now - prev.at) / 1000)) * 100;
    if (percent <= (this.deps.cpuHotPercent ?? 50)) return this.release(p, w, `its CPU use dropped to ${Math.round(percent)}%`);
    w.hotSince ??= prev.at;
    if (!w.hot && now - w.hotSince >= (this.deps.cpuHotMs ?? 180_000)) this.trip(p, w, percent, await this.deps.herdr.processInfo(p.paneId).catch(() => null));
    else if (w.hot) await this.stopHot(p, w, percent);
    return w.hot;
  }

  /** Cool, or attached for real: no longer held. A new episode starts, so a long reattach failure after it is reported again. */
  private release(p: MirrorPane, w: Watch, why: string): false {
    if (w.hot) {
      console.error(`[cloud] reattach ${p.paneId}: released from the CPU hold: ${why}`);
      w.downSince = null;
      w.escalated = false;
    }
    w.hotSince = null;
    w.hot = false;
    w.termAt = null;
    w.gaveUp = false;
    return false;
  }

  /** Hot for `cpuHotMs`: hold it, tell the Workspace agent at once, and send the first, gentle signals. */
  private trip(p: MirrorPane, w: Watch, percent: number, info: PaneProcessInfo | null) {
    const now = this.now();
    w.hot = true;
    w.termAt = now;
    // This report stands for the episode: the generic "not reattached" one after 15 min would say less.
    w.escalated = true;
    const secs = Math.round((now - w.hotSince!) / 1000);
    console.error(`[cloud] reattach ${p.paneId}: something in the tab has used ${Math.round(percent)}% CPU for ${secs}s; marked detached, not typing into it, stopping it`);
    const sent = this.sendStop('SIGTERM', info);
    this.deps.onEscalate?.({ paneId: p.paneId, boxId: p.boxId, kind: 'cpu', attempts: w.attempts, detail: `Something in the tab has used ${Math.round(percent)}% CPU for ${Math.round(secs / 60)} min (a reconnect or retry loop, perhaps). Shephrd holds the tab and types nothing into it. It sent ${sent || 'nothing (no process to signal)'} and will SIGKILL the tab's foreground processes from ${Math.round((this.deps.cpuKillGraceMs ?? 30_000) / 1000)}s on, giving up ${Math.round((this.deps.cpuGiveUpMs ?? 600_000) / 60_000)} min after the heat began. The pane's shell is never killed.` });
  }

  /** Still hot after the trip: SIGKILL once the grace has passed, on every hot sample, until `cpuGiveUpMs`; then say so once and stop. */
  private async stopHot(p: MirrorPane, w: Watch, percent: number) {
    const now = this.now();
    if (w.gaveUp) return;
    if (now - w.hotSince! >= (this.deps.cpuGiveUpMs ?? 600_000)) {
      w.gaveUp = true;
      const mins = Math.round((now - w.hotSince!) / 60_000);
      console.error(`[cloud] reattach ${p.paneId}: still at ${Math.round(percent)}% CPU after ${mins} min; gave up stopping it`);
      this.deps.onEscalate?.({ paneId: p.paneId, boxId: p.boxId, kind: 'cpu', attempts: w.attempts, detail: `Shephrd gave up: something in the tab is still at ${Math.round(percent)}% CPU after ${mins} min, through SIGTERM and SIGKILL of its foreground processes and SIGINT to its shell. It sends nothing more and types nothing into the tab. Look at what runs in it (read the pane), or close the tab and reopen the Session's mirror.` });
      return;
    }
    if (w.termAt !== null && now - w.termAt >= (this.deps.cpuKillGraceMs ?? 30_000)) {
      // Fresh, so a pid that ended since the sample is not signalled under someone else's name.
      const sent = this.sendStop('SIGKILL', await this.deps.herdr.processInfo(p.paneId).catch(() => null));
      if (sent) console.error(`[cloud] reattach ${p.paneId}: still at ${Math.round(percent)}% CPU; sent ${sent}`);
    }
  }

  /**
   * `sig` to each of the pane's foreground processes but its shell, and SIGINT to the shell (what Ctrl+C does: it ends
   * a loop running at the prompt, and an interactive shell survives it). The shell is the Session's tab: never killed.
   * Returns what was sent, for the log and the report.
   */
  private sendStop(sig: 'SIGTERM' | 'SIGKILL', info: PaneProcessInfo | null): string {
    const signal = this.deps.signal;
    if (!signal || !info) return '';
    const shell = info.shell_pid ?? null;
    const hit = (info.foreground_processes ?? []).map((x) => x.pid).filter((pid) => pid !== shell && signal(pid, sig));
    const parts: string[] = [];
    if (hit.length) parts.push(`${sig} to ${hit.join(', ')}`);
    if (shell !== null && signal(shell, 'SIGINT')) parts.push(`SIGINT to the shell ${shell}`);
    return parts.join(' and ');
  }

  private async tickOne(p: MirrorPane, w: Watch) {
    const now = this.now();
    const info = await this.deps.herdr.processInfo(p.paneId).catch(() => null);
    const fg = foreground(info, p.boxId);
    if (fg === 'unknown') {
      this.skip(p, w, "herdr can't say what the tab is running");
      w.unknownSince ??= now;
      if (!w.escalated && now - w.unknownSince >= (this.deps.escalateAfterMs ?? ESCALATE_AFTER_MS)) {
        w.escalated = true;
        this.deps.onEscalate?.({ paneId: p.paneId, boxId: p.boxId, kind: 'stuck', detail: `Shephrd can't tell what the tab is running (herdr gave no usable process info). Unknown for ${Math.round((now - w.unknownSince) / 60_000)} min, ${w.attempts} reattach attempts.`, attempts: w.attempts });
      }
      return;
    }
    w.unknownSince = null;
    if (await this.watchCpu(p, w, info, fg)) {
      w.tail = null;
      w.attachedSince = null;
      this.skip(p, w, 'something in the tab has been using the CPU for minutes (never typed into)');
      return this.down(p, w, 'detached', w.gaveUp ? HOT_GAVE_UP : HOT);
    }
    if (fg === 'attached') {
      w.skipped = '';
      w.waitSince = null;
      w.attachedSince ??= now;
      w.everAttached = true;
      w.blank = 0;
      w.tail = null;
      w.downSince = null;
      w.escalated = false;
      if (this.deps.onScreen && !w.link && now - w.screenAt >= (this.deps.screenMs ?? 20_000)) {
        w.screenAt = now;
        const screen = await this.deps.herdr.readScreen(p.paneId).catch(() => '');
        // Only a screen read while still attached: one read after a drop would be the Mac's shell.
        if (screen.trim() && foreground(await this.deps.herdr.processInfo(p.paneId).catch(() => null), p.boxId) === 'attached') this.deps.onScreen(p.boxId, screen);
      }
      if (w.attempts && now - w.attachedSince >= (this.deps.resetMs ?? 600_000)) w.attempts = 0;
      if (w.link) {
        this.set(p.paneId, w, null);
        this.deps.onAttached?.(p.paneId);
      }
      return;
    }
    w.attachedSince = null;
    if (fg === 'stray') {
      w.tail = null;
      this.skip(p, w, "the tab is connected to the box but not to the agent's tmux session (never typed into)");
      return this.down(p, w, 'detached', STRAY);
    }
    if (fg === 'busy') {
      w.tail = null;
      this.skip(p, w, 'something else is running in the tab (never typed into)');
      return this.down(p, w, 'detached', 'The tab lost its connection to the cloud box and something else is running in it now. Shephrd will not type into it: stop it (Ctrl+C) and the tab reconnects, or press Reconnect.');
    }

    // The pane sits at its shell: the mirror dropped. Is there a running box to go back to?
    const boxes = await this.listBoxes();
    if (!boxes) this.skip(p, w, "Instabox can't be reached to check the box");
    if (!boxes) return this.set(p.paneId, w, 'reconnecting', "The tab lost its connection to the cloud box. Instabox can't be reached to check on it yet; trying again.");
    const box = boxes.find((b) => b.id === p.boxId);
    if (!box || box.state === 'gone') {
      w.downSince = null;
      if (!w.escalated) {
        w.escalated = true;
        this.deps.onEscalate?.({ paneId: p.paneId, boxId: p.boxId, kind: 'deleted', detail: DELETED, attempts: w.attempts });
      }
      return this.set(p.paneId, w, 'deleted', DELETED);
    }
    // A box that was down and is back gets a fresh set of attempts: the ones used up before were for a different outage.
    if (box.state === 'paused' || box.state === 'stopped') {
      w.attempts = 0;
      w.nextAt = 0;
      w.tail = null;
      w.downSince = null;
      w.escalated = false;
      return this.set(p.paneId, w, 'paused', PAUSED);
    }
    if (box.state !== 'running') {
      this.down(p, w, 'reconnecting', 'The tab lost its connection to the cloud box, which is starting up. Reconnecting when it runs.');
      return this.skip(p, w, `the box is ${box.state}, not running yet`);
    }

    // A failed read is not a blank screen: nothing can be judged, and it is said.
    const screen = await this.deps.herdr.readScreen(p.paneId).then((s) => s, () => null);
    if (screen === null) {
      this.down(p, w, 'reconnecting', "The tab lost its connection to the cloud box. Shephrd can't read the tab's screen right now; trying again.");
      return this.skip(p, w, "herdr can't read the tab's screen");
    }
    const reading = readDrop(screen, this.deps.attachLine(p.boxId));
    // A tab being opened is a stamped shell whose attach line is not typed or not run yet (`openMirror`): not a drop.
    if (!reading.safe && !w.everAttached && now - w.firstSeenAt < (this.deps.openGraceMs ?? 60_000)) return this.skip(p, w, 'the tab was just opened, so its attach line may not have run yet');
    if (!reading.safe && !reading.wait) {
      w.waitSince = null;
      // Text on the prompt line, or a screen that isn't the bare prompt a drop leaves: Shephrd waits for it to sit
      // unchanged for `detachedGraceMs` (you may still be typing), then retries like any drop. `type` clears the line
      // and proves the prompt empty before it types, so nothing of yours is run, only cleared.
      if (reading.tail !== w.tail) {
        w.tail = reading.tail;
        w.tailAt = now;
      }
      const at = Math.max(w.nextAt, w.tailAt + (this.deps.detachedGraceMs ?? 60_000));
      const clock = new Date(at).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
      this.down(p, w, 'detached', `The tab lost its connection to the cloud box. ${reading.why} Shephrd will clear the line and reconnect at ${clock} (attempt ${w.attempts + 1}); press Reconnect to do it now.`);
      if (now < at) return this.skip(p, w, `waiting for the line to sit unchanged, next retry ${clock}`);
      return this.retry(p, w);
    }
    this.down(p, w, 'reconnecting', w.attempts ? `The tab lost its connection to the cloud box. Reconnecting (attempt ${w.attempts + 1}).` : 'The tab lost its connection to the cloud box. Reconnecting.');
    if (!reading.safe) return this.waiting(p, w, `waiting for the prompt: ${reading.why}`);
    if (reading.tail !== w.tail) {
      w.tail = reading.tail;
      w.tailAt = now;
      return this.waiting(p, w, 'waiting for the screen to stop changing');
    }
    w.waitSince = null;
    if (now < w.nextAt) return this.skip(p, w, `backing off before attempt ${w.attempts + 1}`);
    if (now - w.tailAt < (this.deps.settleMs ?? 4000)) return this.skip(p, w, 'waiting for the screen to sit unchanged');
    await this.retry(p, w);
  }

  /** The list above may be `boxCheckMs` old, and an ssh could wake a box that paused since: ask again before typing. */
  private async retry(p: MirrorPane, w: Watch) {
    const fresh = (await this.listBoxes(true))?.find((b) => b.id === p.boxId);
    if (fresh?.state !== 'running') return this.skip(p, w, 'the box is not running');
    w.skipped = '';
    await this.type(p, w);
  }

  /** The pane is down with a box that may be running: set the link, and escalate once when the episode runs long. */
  private down(p: MirrorPane, w: Watch, state: CloudLinkState, detail: string) {
    const now = this.now();
    w.downSince ??= now;
    this.set(p.paneId, w, state, detail);
    if (w.escalated || now - w.downSince < (this.deps.escalateAfterMs ?? ESCALATE_AFTER_MS)) return;
    w.escalated = true;
    const mins = Math.round((now - w.downSince) / 60_000);
    const reset = w.blank >= RESET_AFTER ? ` The last ${w.blank} attempts typed nothing because the prompt can't be read: POST /api/agents/${p.paneId}/reconnect?fresh=1 clears the tab and reconnects.` : '';
    this.deps.onEscalate?.({ paneId: p.paneId, boxId: p.boxId, kind: 'stuck', detail: `${detail} Down for ${mins} min, ${w.attempts} reattach attempts.${w.attempts === 0 && w.skipped ? ` No attempt yet: ${w.skipped}.` : ''}${reset}`, attempts: w.attempts });
  }

  /**
   * Put the shell on an empty prompt line and return that prompt, read fresh; null when it can't be shown to be empty.
   * Ctrl+C twice: each draws a new prompt below the old line, so on an empty line the last two lines are the same
   * prompt, and on a line with anything on it (junk, a half-typed command) they differ. Typed text is gone either way.
   */
  private async freshPrompt(paneId: string): Promise<string | null> {
    const gap = this.deps.cancelGapMs ?? 250;
    for (let i = 0; i < 2; i++) {
      await this.deps.herdr.sendKeys(paneId, ['ctrl+c']);
      await new Promise((r) => setTimeout(r, gap));
    }
    const lines = screenLines(await this.deps.herdr.readScreen(paneId).catch(() => ''));
    const [prev, last] = lines.slice(-2);
    if (!prev || !last || !skeleton(last) || DROP_RE.test(last) || !isPrompt(last, prev)) return null;
    return last;
  }

  /**
   * Type the attach line, after one more look at the foreground. Counts as an attempt whether or not it attaches. The
   * prompt line is cleared and read fresh first (`freshPrompt`), and Enter is pressed only when the line then reads
   * exactly "<that prompt> <the attach line>": anything else is cleared with Ctrl+U and nothing runs. Says what it did:
   * only `typed` pressed Enter. The backoff runs from when the attempt ended, not when it began.
   */
  private async type(p: MirrorPane, w: Watch, opts: { reset?: boolean } = {}): Promise<AttemptResult> {
    if (w.hot) return 'hot';
    if (foreground(await this.deps.herdr.processInfo(p.paneId).catch(() => null), p.boxId) !== 'shell') return 'not-shell';
    const backoff = this.deps.backoffMs ?? DEFAULT_BACKOFF_MS;
    w.attempts++;
    const wait = backoff[Math.min(w.attempts, backoff.length) - 1]!;
    const done = (r: AttemptResult): AttemptResult => {
      w.nextAt = this.now() + wait;
      if (r === 'not-empty' || r === 'not-echoed') w.blank++;
      if (r === 'typed') w.blank = 0;
      return r;
    };
    w.nextAt = this.now() + wait;
    w.tail = null;
    w.waitSince = null;
    w.typedAt = this.now();
    // Mouse tracking left on by the dropped session types a report at the prompt on every move or scroll, and would
    // corrupt the reset inside the attach line itself. So when the last attempt typed nothing, or junk is on the
    // screen, or it was asked for (Reset tab), switch the modes off first with a standalone line, then read the prompt.
    const junky = async () => MOUSE_JUNK_RE.test(await this.deps.herdr.readScreen(p.paneId).catch(() => ''));
    let prompt: string | null = null;
    for (let i = 0; i < RESET_TRIES; i++) {
      if (this.deps.herdr.resetModes && (opts.reset || w.blank > 0 || i > 0 || (await junky()))) {
        await this.deps.herdr.resetModes(p.paneId).catch((e) => console.error(`[cloud] reattach ${p.paneId}: the terminal reset failed: ${(e as Error).message}`));
        console.error(`[cloud] reattach ${p.paneId}: reset the terminal's mouse and paste modes before typing`);
      }
      prompt = await this.freshPrompt(p.paneId);
      if (prompt !== null || !this.deps.herdr.resetModes) break;
    }
    if (prompt === null) {
      console.error(`[cloud] reattach ${p.paneId}: couldn't show the prompt line empty; typed nothing (attempt ${w.attempts}, ${w.blank + 1} in a row)`);
      return done('not-empty');
    }
    if (foreground(await this.deps.herdr.processInfo(p.paneId).catch(() => null), p.boxId) !== 'shell') return done('not-shell');
    const line = this.deps.attachLine(p.boxId);
    await this.deps.herdr.sendText(p.paneId, line);
    // The line was empty (`freshPrompt`), so whatever precedes the echoed attach line is the shell's prompt, however it
    // is drawn (a clock, two lines, a right-hand segment). Enter needs the whole attach line, echoed, at the end of the
    // last line after a prompt; a slow echo gets about three seconds.
    if (!(await echoed(() => this.deps.herdr.readScreen(p.paneId), line, prompt))) {
      await this.deps.herdr.sendKeys(p.paneId, ['ctrl+u']);
      console.error(`[cloud] reattach ${p.paneId}: the attach line never showed on the prompt; cleared it, retrying in ${Math.round(wait / 1000)}s (attempt ${w.attempts})`);
      return done('not-echoed');
    }
    await this.deps.herdr.sendKeys(p.paneId, ['enter']);
    console.error(`[cloud] reattach ${p.paneId}: typed the attach line for ${p.boxId} (attempt ${w.attempts})`);
    return done('typed');
  }

  /**
   * The Reconnect action: you asked, so the screen check and the backoff don't apply, but the rest does. The pane must
   * be a mirror pane at its shell (never typed into anything else) and its box must be running. With `fresh` (Reset
   * tab) the pane's screen is cleared first (herdr `pane.clear`), so what a dropped connection left on it (tmux's status
   * row, mouse junk) can't stop the prompt from being read. Resolves only when the attach line was typed and run.
   */
  async reconnect(paneId: string, opts: { fresh?: boolean } = {}): Promise<{ ok: true; already: boolean }> {
    // Never beside a pass: both would see the shell and type the line twice.
    for (let i = 0; this.busy && i < 200; i++) await new Promise((r) => setTimeout(r, 50));
    if (this.busy) throw new ReattachError(409, 'Shephrd is checking this tab right now. Try again in a moment.');
    this.busy = true;
    try {
      return await this.reconnectNow(paneId, opts.fresh ?? false);
    } finally {
      this.busy = false;
    }
  }

  private async reconnectNow(paneId: string, fresh: boolean): Promise<{ ok: true; already: boolean }> {
    const p = (await this.deps.panes())?.find((x) => x.paneId === paneId);
    if (!p) throw new ReattachError(404, 'That is not a cloud Session tab.');
    const w = this.watch(p);
    const fg = foreground(await this.deps.herdr.processInfo(paneId).catch(() => null), p.boxId);
    // Before `attached`: a reconnect loop shows an ssh in front, and is not "already attached".
    if (w.hot) throw new ReattachError(409, 'Something in this tab is using a lot of CPU. Stop it (Ctrl+C) first, then reconnect.');
    if (fg === 'attached') return { ok: true, already: true };
    if (fg === 'stray') throw new ReattachError(409, STRAY);
    if (fg === 'busy') throw new ReattachError(409, 'Something is running in this tab. Stop it (Ctrl+C) so the tab is back at its shell prompt, then reconnect.');
    if (fg === 'unknown') throw new ReattachError(409, "herdr can't say what this tab is running right now. Try again in a moment.");
    const boxes = await this.listBoxes(true);
    if (!boxes) throw new ReattachError(502, "Instabox can't be reached to check on the box. Try again when the network is back.");
    const box = boxes.find((b) => b.id === p.boxId);
    if (!box || box.state === 'gone') throw new ReattachError(409, 'The cloud box was deleted, so there is nothing to reconnect to.');
    if (box.state === 'paused' || box.state === 'stopped') throw new ReattachError(409, 'The cloud box is paused. Send the Session a message to wake it; the tab reconnects by itself.');
    if (box.state !== 'running') throw new ReattachError(409, 'The cloud box is not running yet. The tab reconnects by itself when it is.');
    // Pressed again while the last attach line is still connecting: don't type a second one over it.
    if (this.now() - w.typedAt < RECONNECT_GAP_MS) throw new ReattachError(409, 'The tab is already reconnecting. Give it a few seconds.');
    if (fresh) {
      if (!this.deps.herdr.clear) throw new ReattachError(409, "This server can't clear a tab's screen.");
      await this.deps.herdr.clear(paneId);
      await new Promise((r) => setTimeout(r, this.deps.cancelGapMs ?? 250));
      console.error(`[cloud] reattach ${paneId}: cleared the tab's screen (Reset tab)`);
    }
    w.attempts = 0;
    const r = await this.type(p, w, { reset: fresh });
    if (r === 'not-empty') throw new ReattachError(409, fresh ? "Shephrd still can't show the tab's prompt line empty, so it typed nothing. Something may be typing into the tab; try again in a moment." : UNREADABLE);
    if (r === 'not-echoed') throw new ReattachError(409, "The attach line didn't come out on the tab's prompt (something kept typing into it, such as mouse scrolling), so it was cleared and nothing ran. Try again, or reset the tab.");
    if (r !== 'typed') throw new ReattachError(409, 'The tab changed while reconnecting. Try again.');
    this.set(paneId, w, 'reconnecting', 'The tab lost its connection to the cloud box. Reconnecting.');
    return { ok: true, already: false };
  }
}
