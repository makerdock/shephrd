/**
 * Mirror reattach: when a cloud Session's mirror pane loses its `instabox ssh` (the Mac slept, the network reset), put
 * it back by itself, and never type into anything but the bare shell prompt the drop left behind.
 *
 * The box and its Claude Code keep running through a drop, and Messages reach the box over exec (`prompt.ts`), so this
 * is about the visible tab and what the Session's card says. Every `tickMs` (5 s), per pane stamped
 * `shephrd_runner=cloud` + `shephrd_box`:
 *
 * 1. **Foreground** (`herdr/client.ts` `paneProcessInfo`, classified by `foreground`): `attached` (ssh / instabox in
 *    the foreground), `shell` (the foreground process group is the pane's login shell alone: the mirror dropped),
 *    `busy` (anything else: you ran something in the tab) or `unknown` (herdr gave nothing to go on; wait).
 * 2. **Box** (dropped panes only): one provider `list` per `boxCheckMs` (30 s), which never wakes a box. Running → go on.
 *    Paused or stopped → `paused`, deleted → `deleted`: nothing is typed, and the Session's card says so.
 * 3. **Screen** (`readDrop`): the pane's last lines must be an ssh disconnect message followed by nothing but a prompt
 *    (or our own failed attach line, its output, and the same prompt again), and must be unchanged for `settleMs`.
 *    Anything else, such as a command you ran or text on the prompt line, means the tab is yours: `detached`, with a
 *    Reconnect action (`reconnect`: Ctrl+C to clear the prompt line, then the attach line), and nothing typed.
 * 4. **Attach**: the foreground is read once more, the prompt line is cleared (Ctrl+U), then the fixed attach line (`attachLine(boxId)`: the provider's
 *    argv for `ATTACH_COMMAND`, never anything from a pane, a box or a request) is typed with Enter.
 *
 * Backoff and cap: after attempt n the next waits `backoffMs[n-1]` (15 s … 5 min); after `maxAttempts` (6) the pane is
 * `detached` until you press Reconnect. The count starts over once a pane has stayed attached for `resetMs` (10 min),
 * so a box that keeps dropping stops being retyped into.
 *
 * The prompt: text typed on the prompt line and left there can only be told from the prompt when the prompt is known,
 * so nothing is typed after a drop until it is. It is read off the line every attach is typed on ("<prompt> <attach
 * line>": at spawn by `session.ts` `openMirror`, and here) and kept on the pane as `shephrd_prompt`, so it survives a
 * restart. A pane with none borrows the other mirror panes' (they start the same shell in the same folder). A tab
 * opened before this existed, with no other to borrow from, is `detached` at its first drop: one Reconnect teaches it.
 */
import type { CloudLink, CloudLinkState } from '@shephrd/shared';
import type { PaneProcessInfo } from '../herdr/client.ts';
import type { Box, BoxProvider } from './provider.ts';
import { redact } from './secrets.ts';

/** A mirror pane and the box it shows. */
export interface MirrorPane {
  paneId: string;
  boxId: string;
  /** The pane's bare shell prompt, when it was noted on the pane (`shephrd_prompt`) at an earlier attach. */
  prompt?: string | null;
}

/** What a pane's terminal is running, as far as reattaching goes. */
export type Foreground = 'attached' | 'shell' | 'busy' | 'unknown';

const base = (s: string | null | undefined) => (s ?? '').split('/').pop() ?? '';
/** Login and interactive shells a herdr pane starts (`-zsh`, `zsh`, `/bin/bash`). */
const SHELL_RE = /^-?(zsh|bash|fish|sh|dash|ksh|tcsh|csh)$/;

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
  // `instabox ssh` execs the system ssh (`… <box>@ssh.instabox.sh …`); either one in the foreground, naming this box,
  // is the mirror. An ssh to anywhere else, another box included, is something you ran.
  const mirror = others.some((p) => {
    const name = base(p.argv0) || p.name;
    const cmd = p.cmdline ?? (p.argv ?? []).join(' ');
    return (name === 'ssh' || name === 'instabox') && cmd.includes(boxId);
  });
  return mirror ? 'attached' : 'busy';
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

export interface DropReading {
  /** The pane sits at the bare prompt a drop (or our own failed attach) left: typing the attach line is safe. */
  safe: boolean;
  /** Not safe, but only because the prompt isn't drawn yet: look again rather than hand the tab to the user. */
  wait: boolean;
  /** Why not, in the user's words; '' when safe. */
  why: string;
  /** The lines the verdict rests on. Two readings `settleMs` apart must give the same tail before anything is typed. */
  tail: string;
  /** The bare prompt, when an attach line on screen showed it. */
  prompt: string | null;
}

const UNKNOWN_PROMPT = "Shephrd hasn't seen this shell's prompt yet, so it can't tell typed text from the prompt and left the tab alone. Reconnect once and it will know.";
const YOURS = 'Something was typed or run in this tab after the connection dropped, so Shephrd left it alone.';

/**
 * Read a dropped pane's screen. Safe only when its end is one of:
 * - an ssh disconnect line (`DROP_RE`), then exactly one line, the prompt (the drop itself); or
 * - our attach line, its output, and a last line that is the very prompt the attach line was typed at, with no other
 *   prompt in between (an attach that failed: the network wasn't back yet).
 * After a drop the last line must be one of the known `prompts` and no more, so text typed after it fails the reading;
 * with no prompt known the drop is never safe (Reconnect teaches it).
 */
export function readDrop(screen: string, attachLine: string, prompts: string[]): DropReading {
  const lines = screen
    .split('\n')
    .map((l) => stripMouseReports(l).trimEnd())
    .filter((l) => l.trim());
  const no = (why: string, wait = false): DropReading => ({ safe: false, wait, why, tail: lines.slice(-4).join('\n'), prompt: null });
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
    return { safe: true, wait: false, why: '', tail: lines.slice(attach).join('\n'), prompt: bare };
  }
  if (drop < 0) return no(YOURS);
  // The disconnect message is the last thing printed: the prompt comes next.
  if (drop === end) return no('Waiting for the shell prompt.', true);
  // One line after the message, no more: a command you ran since would add its own line (and a prompt of two lines
  // can't be told from one, so such a shell gets Reconnect instead).
  if (end - drop > 1) return no(YOURS);
  if (!prompts.length) return no(UNKNOWN_PROMPT);
  if (!prompts.some((p) => isPrompt(last, p))) return no(YOURS);
  return { safe: true, wait: false, why: '', tail: lines.slice(drop).join('\n'), prompt: null };
}

/**
 * The bare prompt, read off a line just typed and not yet run ("<prompt> <typed>"). The terminal echoes a long line
 * in pieces, so this looks a few times (up to about a second) for the start of `typed`; null when it never shows or the
 * prompt has no letters or digits to compare.
 */
export async function promptBefore(readScreen: () => Promise<string>, typed: string, tries = 8, gapMs = 150): Promise<string | null> {
  const head = typed.slice(0, 40);
  for (let i = 0; i < tries; i++) {
    const at = stripMouseReports(await readScreen().catch(() => '')).split('\n').findLast((l) => l.includes(head));
    if (at) {
      const bare = at.slice(0, at.indexOf(head)).trimEnd();
      return skeleton(bare) ? bare : null;
    }
    await new Promise((r) => setTimeout(r, gapMs));
  }
  return null;
}

/** The herdr calls reattaching needs. `session.ts` passes the real client; tests pass a fake terminal. */
export interface ReattachHerdr {
  processInfo(paneId: string): Promise<PaneProcessInfo>;
  /** The pane's last lines, unwrapped. */
  readScreen(paneId: string): Promise<string>;
  sendText(paneId: string, text: string): Promise<void>;
  sendKeys(paneId: string, keys: string[]): Promise<void>;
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
  /** A pane's bare prompt was read off an attach line: keep it with the pane, so a restart doesn't forget it. */
  rememberPrompt?(paneId: string, prompt: string): void;
  /** A dropped pane is attached again: herdr's agent state for it can be reported afresh. */
  onAttached?(paneId: string): void;
  now?: () => number;
  tickMs?: number;
  /** How long a safe screen must stay unchanged before the attach line is typed (4 s). */
  settleMs?: number;
  /** The wait after attempt n is `backoffMs[n-1]` (the last one repeats). */
  backoffMs?: number[];
  /** Attach attempts per run of drops; past it the pane is `detached` until Reconnect (6). */
  maxAttempts?: number;
  /** A pane attached this long has recovered: its attempt count starts over (10 min). */
  resetMs?: number;
  /** How long a pane never yet seen attached may sit at a shell with no drop on screen before it is `detached` (60 s). */
  openGraceMs?: number;
  /** The least time between two provider lists (30 s, the bridge's own idle check: a paused box is the normal idle state). */
  boxCheckMs?: number;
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
  /** The bare prompt, once an attach line on screen has shown it. */
  prompt: string | null;
  attachedSince: number | null;
  /** When this pane was first looked at, and whether it has been seen attached since. */
  firstSeenAt: number;
  everAttached: boolean;
  /** When the attach line was last typed. */
  typedAt: number;
}

export const DEFAULT_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000];
export const DEFAULT_MAX_ATTEMPTS = 6;
/** The least time between an attach line and a Reconnect typing another. */
const RECONNECT_GAP_MS = 10_000;

const PAUSED = 'Its cloud box is paused, so the tab is disconnected. Nothing is lost: send it a message to wake the box, and the tab reconnects by itself.';
const DELETED = 'Its cloud box was deleted (closed, or its 24-hour limit passed), so the tab has nothing to connect to. Work that was pushed is on GitHub; close the Session.';

export class MirrorReattach {
  private readonly deps: ReattachDeps;
  private readonly watches = new Map<string, Watch>();
  private timer: NodeJS.Timeout | null = null;
  private busy = false;
  private borrowed: string[] = [];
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
    return this.watches.get(paneId)?.link ?? null;
  }

  /** How many attach lines were typed into a pane since it last recovered. For tests and logs. */
  attempts(paneId: string): number {
    return this.watches.get(paneId)?.attempts ?? 0;
  }

  private watch(p: MirrorPane): Watch {
    let w = this.watches.get(p.paneId);
    if (!w || w.boxId !== p.boxId) {
      w = { boxId: p.boxId, link: null, attempts: 0, nextAt: 0, tail: null, tailAt: 0, prompt: null, attachedSince: null, firstSeenAt: this.now(), everAttached: false, typedAt: Number.NEGATIVE_INFINITY };
      this.watches.set(p.paneId, w);
    }
    if (w.prompt === null && p.prompt) w.prompt = p.prompt;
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
      const panes = await this.deps.panes();
      if (!panes) return;
      const live = new Set(panes.map((p) => p.paneId));
      for (const id of [...this.watches.keys()]) if (!live.has(id)) this.watches.delete(id);
      // A pane whose prompt isn't known yet goes by the other mirror panes': the same shell, started in the same folder.
      this.borrowed = [...new Set(panes.map((p) => this.watch(p).prompt).filter((x): x is string => !!x))];
      for (const p of panes) {
        try {
          await this.tickOne(p, this.watch(p));
        } catch (err) {
          console.error(`[cloud] reattach ${p.paneId}:`, redact((err as Error).message));
        }
      }
    } finally {
      this.busy = false;
    }
  }

  private async tickOne(p: MirrorPane, w: Watch) {
    const now = this.now();
    const fg = foreground(await this.deps.herdr.processInfo(p.paneId).catch(() => null), p.boxId);
    if (fg === 'unknown') return;
    if (fg === 'attached') {
      w.attachedSince ??= now;
      w.everAttached = true;
      w.tail = null;
      if (w.attempts && now - w.attachedSince >= (this.deps.resetMs ?? 600_000)) w.attempts = 0;
      if (w.link) {
        this.set(p.paneId, w, null);
        this.deps.onAttached?.(p.paneId);
      }
      return;
    }
    w.attachedSince = null;
    if (fg === 'busy') {
      w.tail = null;
      return this.set(p.paneId, w, 'detached', 'The tab lost its connection to the cloud box and something else is running in it now. Stop that, then reconnect.');
    }

    // The pane sits at its shell: the mirror dropped. Is there a running box to go back to?
    const boxes = await this.listBoxes();
    if (!boxes) return this.set(p.paneId, w, 'reconnecting', "The tab lost its connection to the cloud box. Instabox can't be reached to check on it yet; trying again.");
    const box = boxes.find((b) => b.id === p.boxId);
    if (!box || box.state === 'gone') return this.set(p.paneId, w, 'deleted', DELETED);
    if (box.state === 'paused' || box.state === 'stopped') return this.set(p.paneId, w, 'paused', PAUSED);
    if (box.state !== 'running') return this.set(p.paneId, w, 'reconnecting', 'The tab lost its connection to the cloud box, which is starting up. Reconnecting when it runs.');

    const max = this.deps.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    const reading = readDrop(await this.deps.herdr.readScreen(p.paneId).catch(() => ''), this.deps.attachLine(p.boxId), w.prompt !== null ? [w.prompt] : this.borrowed);
    if (reading.prompt) this.learn(p.paneId, w, reading.prompt);
    // A tab being opened is a stamped shell whose attach line is not typed or not run yet (`openMirror`): not a drop.
    if (!reading.safe && !w.everAttached && now - w.firstSeenAt < (this.deps.openGraceMs ?? 60_000)) return;
    if (!reading.safe && !reading.wait) {
      w.tail = null;
      return this.set(p.paneId, w, 'detached', `The tab lost its connection to the cloud box. ${reading.why}`);
    }
    if (w.attempts >= max) return this.set(p.paneId, w, 'detached', `The tab lost its connection to the cloud box and reconnecting failed ${max} times in a row, so Shephrd stopped trying.`);
    this.set(p.paneId, w, 'reconnecting', w.attempts ? `The tab lost its connection to the cloud box. Reconnecting (attempt ${w.attempts + 1} of ${max}).` : 'The tab lost its connection to the cloud box. Reconnecting.');
    if (!reading.safe) return;
    if (reading.tail !== w.tail) {
      w.tail = reading.tail;
      w.tailAt = now;
      return;
    }
    if (now < w.nextAt || now - w.tailAt < (this.deps.settleMs ?? 4000)) return;
    // The list above may be `boxCheckMs` old, and an ssh could wake a box that paused since: ask again before typing.
    const fresh = (await this.listBoxes(true))?.find((b) => b.id === p.boxId);
    if (fresh?.state !== 'running') return;
    await this.type(p, w, false);
  }

  private learn(paneId: string, w: Watch, prompt: string) {
    if (w.prompt === prompt) return;
    w.prompt = prompt;
    this.deps.rememberPrompt?.(paneId, prompt);
  }

  /** Type the attach line, after one more look at the foreground. Counts as an attempt whether or not it attaches. */
  private async type(p: MirrorPane, w: Watch, clearLine: boolean) {
    if (foreground(await this.deps.herdr.processInfo(p.paneId).catch(() => null), p.boxId) !== 'shell') return false;
    const backoff = this.deps.backoffMs ?? DEFAULT_BACKOFF_MS;
    w.attempts++;
    w.nextAt = this.now() + backoff[Math.min(w.attempts, backoff.length) - 1]!;
    w.tail = null;
    w.typedAt = this.now();
    const line = this.deps.attachLine(p.boxId);
    // Clear the prompt line first, so the attach line runs as typed even with mouse-report junk on it. Reconnect (you
    // asked, and the line may hold anything) uses Ctrl+C, which also drops an open quote; a drop read as safe holds at
    // most junk, so Ctrl+U will do.
    await this.deps.herdr.sendKeys(p.paneId, [clearLine ? 'ctrl+c' : 'ctrl+u']);
    await this.deps.herdr.sendText(p.paneId, line);
    // The line now reads "<prompt> <attach line>": the text before ours is this shell's prompt, kept for the next drop.
    const bare = await promptBefore(() => this.deps.herdr.readScreen(p.paneId), line);
    if (bare) this.learn(p.paneId, w, bare);
    await this.deps.herdr.sendKeys(p.paneId, ['enter']);
    console.error(`[cloud] reattach ${p.paneId}: typed the attach line for ${p.boxId} (attempt ${w.attempts})`);
    return true;
  }

  /**
   * The Reconnect action: you asked, so the screen check and the attempt cap don't apply, but the rest does. The
   * pane must be a mirror pane at its shell (never typed into anything else) and its box must be running.
   */
  async reconnect(paneId: string): Promise<{ ok: true; already: boolean }> {
    // Never beside a pass: both would see the shell and type the line twice.
    for (let i = 0; this.busy && i < 200; i++) await new Promise((r) => setTimeout(r, 50));
    if (this.busy) throw new ReattachError(409, 'Shephrd is checking this tab right now. Try again in a moment.');
    this.busy = true;
    try {
      return await this.reconnectNow(paneId);
    } finally {
      this.busy = false;
    }
  }

  private async reconnectNow(paneId: string): Promise<{ ok: true; already: boolean }> {
    const p = (await this.deps.panes())?.find((x) => x.paneId === paneId);
    if (!p) throw new ReattachError(404, 'That is not a cloud Session tab.');
    const w = this.watch(p);
    const fg = foreground(await this.deps.herdr.processInfo(paneId).catch(() => null), p.boxId);
    if (fg === 'attached') return { ok: true, already: true };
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
    w.attempts = 0;
    if (!(await this.type(p, w, true))) throw new ReattachError(409, 'The tab changed while reconnecting. Try again.');
    this.set(paneId, w, 'reconnecting', 'The tab lost its connection to the cloud box. Reconnecting.');
    return { ok: true, already: false };
  }
}
