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
 *    Reconnect action (`reconnect`), and nothing typed.
 * 4. **Attach**: the foreground is read once more, then the fixed attach line (`attachLine(boxId)`: the provider's
 *    argv for `ATTACH_COMMAND`, never anything from a pane, a box or a request) is typed with Enter.
 *
 * Backoff and cap: after attempt n the next waits `backoffMs[n-1]` (15 s … 5 min); after `maxAttempts` (6) the pane is
 * `detached` until you press Reconnect. The count starts over once a pane has stayed attached for `resetMs` (10 min),
 * so a box that keeps dropping stops being retyped into.
 *
 * Known limit: text typed on the prompt line in the few seconds between the drop and the first look, and then left
 * there, can only be told from the prompt once the prompt is known (from an earlier attach line on screen). Until then
 * the two unchanged looks `settleMs` apart are the only check.
 */
import type { CloudLink, CloudLinkState } from '@shephrd/shared';
import type { PaneProcessInfo } from '../herdr/client.ts';
import type { Box, BoxProvider } from './provider.ts';
import { redact } from './secrets.ts';

/** A mirror pane and the box it shows. */
export interface MirrorPane {
  paneId: string;
  boxId: string;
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
    return procs.length === 1 && (group === null || group === shell) && SHELL_RE.test(base(p.argv0) || p.name) ? 'shell' : 'unknown';
  }
  // `instabox ssh` execs the system ssh; either one in the foreground, for this box or Instabox's gateway, is the mirror.
  const mirror = others.some((p) => {
    const name = base(p.argv0) || p.name;
    const cmd = p.cmdline ?? (p.argv ?? []).join(' ');
    return (name === 'ssh' || name === 'instabox') && (cmd.includes(boxId) || /instabox/i.test(cmd));
  });
  return mirror ? 'attached' : 'busy';
}

/** What ssh (or the network) prints when a session is cut, anywhere on a line: the old TUI's text may sit beside it. */
export const DROP_RE =
  /Connection to \S+ closed|closed by remote host|client_loop: send disconnect|Connection reset by peer|Operation timed out|Connection timed out|Broken pipe|not responding|Network is (down|unreachable)|No route to host|Could not resolve hostname/;

/** A prompt's letters and digits: its status glyphs change (`ツ` → `✖` after a failed command), these don't. */
const skeleton = (s: string) => s.replace(/[^A-Za-z0-9]+/g, '');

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

const YOURS = 'Something was typed or run in this tab after the connection dropped, so Shephrd left it alone.';

/**
 * Read a dropped pane's screen. Safe only when its end is one of:
 * - an ssh disconnect line (`DROP_RE`), then one or two prompt lines and nothing else (the drop itself); or
 * - our attach line, its output, and a last line that is the very prompt the attach line was typed at, with no other
 *   prompt in between (an attach that failed: the network wasn't back yet).
 * With a known `prompt`, the last line must also be that prompt and no more: text typed after it fails the reading.
 */
export function readDrop(screen: string, attachLine: string, prompt: string | null): DropReading {
  const lines = screen
    .split('\n')
    .map((l) => l.trimEnd())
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
    if (skeleton(last) !== sk) return no(YOURS);
    for (let i = attach + 1; i < end; i++) if (skeleton(lines[i]!).startsWith(sk)) return no(YOURS);
    return { safe: true, wait: false, why: '', tail: lines.slice(attach).join('\n'), prompt: bare };
  }
  if (drop < 0) return no(YOURS);
  // The disconnect message is the last thing printed: the prompt comes next.
  if (drop === end) return no('Waiting for the shell prompt.', true);
  if (end - drop > 2) return no(YOURS);
  if (prompt !== null && skeleton(last) !== skeleton(prompt)) return no(YOURS);
  return { safe: true, wait: false, why: '', tail: lines.slice(drop).join('\n'), prompt: null };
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
  /** Every mirror pane right now (stamped `shephrd_runner=cloud` + `shephrd_box`), Sessions and Workers. */
  panes(): MirrorPane[] | Promise<MirrorPane[]>;
  /** The one line ever typed: the provider's attach argv for this box, shell-quoted. Built from the box id alone. */
  attachLine(boxId: string): string;
  /** A pane's link changed (dropped, paused, reconnected, …): republish the state. */
  onChange?(paneId: string): void;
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
}

export const DEFAULT_BACKOFF_MS = [15_000, 30_000, 60_000, 120_000, 300_000];
export const DEFAULT_MAX_ATTEMPTS = 6;

const PAUSED = 'Its cloud box is paused, so the tab is disconnected. Nothing is lost: send it a message to wake the box, and the tab reconnects by itself.';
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
    return this.watches.get(paneId)?.link ?? null;
  }

  /** How many attach lines were typed into a pane since it last recovered. For tests and logs. */
  attempts(paneId: string): number {
    return this.watches.get(paneId)?.attempts ?? 0;
  }

  private watch(p: MirrorPane): Watch {
    let w = this.watches.get(p.paneId);
    if (!w || w.boxId !== p.boxId) {
      w = { boxId: p.boxId, link: null, attempts: 0, nextAt: 0, tail: null, tailAt: 0, prompt: null, attachedSince: null };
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
      const panes = await this.deps.panes();
      const live = new Set(panes.map((p) => p.paneId));
      for (const id of [...this.watches.keys()]) if (!live.has(id)) this.watches.delete(id);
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
    const reading = readDrop(await this.deps.herdr.readScreen(p.paneId).catch(() => ''), this.deps.attachLine(p.boxId), w.prompt);
    if (reading.prompt) w.prompt = reading.prompt;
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
    await this.type(p, w, false);
  }

  /** Type the attach line, after one more look at the foreground. Counts as an attempt whether or not it attaches. */
  private async type(p: MirrorPane, w: Watch, clearLine: boolean) {
    if (foreground(await this.deps.herdr.processInfo(p.paneId).catch(() => null), p.boxId) !== 'shell') return false;
    const backoff = this.deps.backoffMs ?? DEFAULT_BACKOFF_MS;
    w.attempts++;
    w.nextAt = this.now() + backoff[Math.min(w.attempts, backoff.length) - 1]!;
    w.tail = null;
    // Reconnect only (you asked): Ctrl+U drops whatever sits on the prompt line, so the attach line runs as typed.
    if (clearLine) await this.deps.herdr.sendKeys(p.paneId, ['ctrl+u']);
    await this.deps.herdr.sendText(p.paneId, this.deps.attachLine(p.boxId));
    await this.deps.herdr.sendKeys(p.paneId, ['enter']);
    console.error(`[cloud] reattach ${p.paneId}: typed the attach line for ${p.boxId} (attempt ${w.attempts})`);
    return true;
  }

  /**
   * The Reconnect action: you asked, so the screen check and the attempt cap don't apply, but the rest does. The
   * pane must be a mirror pane at its shell (never typed into anything else) and its box must be running.
   */
  async reconnect(paneId: string): Promise<{ ok: true; already: boolean }> {
    const p = (await this.deps.panes()).find((x) => x.paneId === paneId);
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
    if (box.state !== 'running') throw new ReattachError(409, 'The cloud box is paused. Send the Session a message to wake it; the tab reconnects by itself.');
    w.attempts = 0;
    if (!(await this.type(p, w, true))) throw new ReattachError(409, 'The tab changed while reconnecting. Try again.');
    this.set(paneId, w, 'reconnecting', 'The tab lost its connection to the cloud box. Reconnecting.');
    return { ok: true, already: false };
  }
}
