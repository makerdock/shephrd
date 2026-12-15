import path from 'node:path';
import type { ChatMessage, CloudChatState } from '@shephrd/shared';
import { redactDeep } from '../redact.ts';
import { TranscriptTracker } from '../transcripts/claude.ts';
import type { BoxProvider, BoxState } from './provider.ts';
import { redact } from './secrets.ts';

/**
 * A cloud Session's chat, read from the box's own Claude Code transcript (`~/.claude/projects/<cwd>/<session>.jsonl`)
 * over the exec bridge. A cloud Session has no transcript on this machine (its mirror pane shows the box's tmux), so
 * until this the chat was that screen, and blank whenever the `instabox ssh` mirror was down. Here the same JSONL a local
 * Claude Code writes is read incrementally by byte offset and parsed by the one `TranscriptTracker`, so the chat does
 * not depend on the mirror at all, and picks up again by itself after a box restart or a network drop.
 *
 * - Rate: one exec per box per `workingMs` (2 s) while its agent works or the Session is open, `idleMs` (15 s) otherwise;
 *   one read in flight per box. After a failed read, the wait grows (`backoffMs`).
 * - Never wakes a box: an exec wakes a paused one, so each read first asks the provider's `list` (which wakes nothing) and
 *   goes on only when the box is `running`. An idle box is asked for right before its read; a working one (the bridge holds
 *   its lease) may use an answer up to `runningMs` (30 s) old. A list that fails means not known, so nothing is read.
 * - Never blank: a slow or failed read keeps the messages already read; `state()` says what is going on.
 * - Redaction: every string in every message goes through `redact` before it is kept, so nothing else sees a secret.
 * - Path: the box-side `transcript_path` a hook sent (`notePath`), else the newest transcript under the box's `~/.claude`.
 */
export interface BoxTranscriptOptions {
  now?: () => number;
  /** Minimum gap between reads while the agent is working or the Session is open (default 2 s). */
  workingMs?: number;
  /** Minimum gap between reads otherwise (default 15 s). */
  idleMs?: number;
  /** The wait after the first failed read, doubling up to `maxBackoffMs` (default 2 s, 60 s). */
  backoffMs?: number;
  maxBackoffMs?: number;
  /** The most bytes one read brings back (default 512 KB). */
  maxBytes?: number;
  /** The first read of a long transcript starts this far from its end (default 256 KB); older history is not read. */
  firstBytes?: number;
  /** One exec's time limit (default 15 s). */
  execTimeoutMs?: number;
  /** How long a `running` answer of the provider's list is good for while the agent works (default 30 s). Idle: never reused. */
  runningMs?: number;
}

/** What `read` says about one box. `messages` is whatever has been read so far, and survives a failed read. */
export interface BoxChat {
  messages: ChatMessage[];
  /** Names the transcript file being read (`box:<box>:<file>`), so another file or a rewritten one is another session to the apps. */
  sessionId: string;
  /** What the reader knows: `ok` (messages read), `empty` (file read, no messages), `none` (no transcript file on the box), `failed` (the last read failed), `paused` (not read: the box is not running), `deleted` (not read: the provider no longer lists the box). */
  status: 'ok' | 'empty' | 'none' | 'failed' | 'paused' | 'deleted' | 'unread';
  readAt: number | null;
  failures: number;
  nextReadAt: number | null;
  /** Counts up whenever `messages` changes: a cheap way to tell a caller there is something new. */
  version: number;
}

export const TRANSCRIPT_MARKER = 'SHEPHRD_TRANSCRIPT';
/** A path a hook may name: absolute, under a box's home, a `.jsonl`, no way out of the quotes it is put in. */
const PATH_RE = /^\/[A-Za-z0-9_.@+\-/ ]{1,500}\.jsonl$/;
export const validTranscriptPath = (p: string) => PATH_RE.test(p) && !p.split('/').includes('..');

/**
 * The exec script: the transcript's size, where this read starts, its path, then at most `max` bytes from `offset`
 * (from `size - first` when `offset` is 0 and the file is bigger than that). `file` null: the newest transcript.
 */
export function transcriptReadScript(file: string | null, offset: number, max: number, first: number): string {
  const o = Math.max(0, Math.floor(offset));
  const pick = file && validTranscriptPath(file) ? `f='${file}'` : `f=$(ls -t "$HOME"/.claude/projects/*/*.jsonl 2>/dev/null | head -1)`;
  return `${pick}
if [ -z "$f" ] || [ ! -f "$f" ]; then echo "${TRANSCRIPT_MARKER} none"; exit 0; fi
size=$(wc -c < "$f" | tr -d ' ')
from=${o}
if [ "$from" -eq 0 ] && [ "$size" -gt ${Math.floor(first)} ]; then from=$((size - ${Math.floor(first)})); fi
echo "${TRANSCRIPT_MARKER} $size $from $f"
if [ "$size" -gt "$from" ]; then tail -c +$((from + 1)) "$f" | head -c ${Math.max(1, Math.floor(max))}; fi
`;
}

export type TranscriptRead = { none: true } | { none?: false; size: number; from: number; file: string; chunk: string };

export function parseTranscriptRead(stdout: string): TranscriptRead | null {
  const nl = stdout.indexOf('\n');
  const head = (nl < 0 ? stdout : stdout.slice(0, nl)).trim();
  if (head === `${TRANSCRIPT_MARKER} none`) return { none: true };
  const m = new RegExp(`^${TRANSCRIPT_MARKER} (\\d+) (\\d+) (.+)$`).exec(head);
  if (!m) return null;
  return { size: Number(m[1]), from: Number(m[2]), file: m[3]!, chunk: nl < 0 ? '' : stdout.slice(nl + 1) };
}

/** The least time before a box found not running is looked up again. */
const NOT_RUNNING_MS = 5000;

interface BoxEntry {
  tracker: TranscriptTracker;
  hinted: string | null;
  file: string | null;
  sessionId: string;
  /** How many times the read started over: part of `sessionId`, so a file rewritten in place is told apart too. */
  restarts: number;
  /** Bytes of the box's file already consumed (whole lines only). */
  offset: number;
  messages: ChatMessage[];
  version: number;
  status: BoxChat['status'];
  readAt: number | null;
  startedAt: number;
  failures: number;
  nextAt: number;
  inflight: Promise<void> | null;
}

export class BoxTranscripts {
  private readonly boxes = new Map<string, BoxEntry>();
  private readonly provider: Pick<BoxProvider, 'exec' | 'list'>;
  /** The provider's last list, and the one being asked for: one call serves every box read at the same time. */
  private listed: { at: number; boxes: Map<string, BoxState> } | null = null;
  private listing: Promise<Map<string, BoxState>> | null = null;
  private readonly now: () => number;
  private readonly o: Required<Omit<BoxTranscriptOptions, 'now'>>;

  constructor(provider: Pick<BoxProvider, 'exec' | 'list'>, opts: BoxTranscriptOptions = {}) {
    this.provider = provider;
    this.now = opts.now ?? Date.now;
    this.o = { workingMs: opts.workingMs ?? 2000, idleMs: opts.idleMs ?? 15_000, backoffMs: opts.backoffMs ?? 2000, maxBackoffMs: opts.maxBackoffMs ?? 60_000, maxBytes: opts.maxBytes ?? 512 * 1024, firstBytes: opts.firstBytes ?? 256 * 1024, execTimeoutMs: opts.execTimeoutMs ?? 15_000, runningMs: opts.runningMs ?? 30_000 };
  }

  private entry(boxId: string): BoxEntry {
    let e = this.boxes.get(boxId);
    if (!e) {
      e = { tracker: new TranscriptTracker(`box:${boxId}`, ''), hinted: null, file: null, sessionId: `box:${boxId}`, restarts: 0, offset: 0, messages: [], version: 0, status: 'unread', readAt: null, startedAt: Number.NEGATIVE_INFINITY, failures: 0, nextAt: 0, inflight: null };
      this.boxes.set(boxId, e);
    }
    return e;
  }

  /** A hook named the box-side transcript path. A different path than the one being read starts the read over. */
  notePath(boxId: string, file: string) {
    if (!validTranscriptPath(file)) return;
    const e = this.entry(boxId);
    if (e.hinted === file) return;
    e.hinted = file;
    // A new session in the box (a /clear, a restart): its file is read from the start, the old messages are replaced then.
    e.nextAt = 0;
    e.startedAt = Number.NEGATIVE_INFINITY;
  }

  /** What has been read so far for a box, without any exec. */
  get(boxId: string): BoxChat {
    const e = this.entry(boxId);
    return { messages: e.messages, sessionId: e.sessionId, status: e.status, readAt: e.readAt, failures: e.failures, nextReadAt: e.failures ? e.nextAt : null, version: e.version };
  }

  /** The box is gone for good: forget what was read. */
  forget(boxId: string) {
    this.boxes.delete(boxId);
  }

  /**
   * Read what is new in the box's transcript, unless the rate cap says it is too soon (then the cached messages are the
   * answer). `running: false`: the caller knows the box is paused or gone, so nothing is asked at all; `true` only means
   * it does not know that, and the box's state is checked before the exec (`stateOf`). One read per box at a time: a
   * caller that arrives during one waits for the same one. Never rejects.
   */
  read(boxId: string, opts: { working: boolean; running: boolean }): Promise<void> {
    const e = this.entry(boxId);
    if (!opts.running) {
      e.status = e.messages.length ? e.status : 'paused';
      return Promise.resolve();
    }
    if (e.inflight) return e.inflight;
    const now = this.now();
    const gap = opts.working ? this.o.workingMs : this.o.idleMs;
    if (now < e.nextAt || now - e.startedAt < gap) return Promise.resolve();
    e.startedAt = now;
    e.inflight = this.once(boxId, e, opts.working).finally(() => {
      e.inflight = null;
    });
    return e.inflight;
  }

  /**
   * The box's state from the provider's list, which wakes nothing. `maxAgeMs` lets a recent `running` be used again; any
   * other answer is always asked for anew, so a box that was just woken is read at once.
   */
  private async stateOf(boxId: string, maxAgeMs: number): Promise<BoxState> {
    if (this.listed && this.now() - this.listed.at < maxAgeMs && this.listed.boxes.get(boxId) === 'running') return 'running';
    this.listing ??= this.provider
      .list({ shephrd: '1' })
      .then((all) => {
        const boxes = new Map(all.map((b) => [b.id, b.state]));
        this.listed = { at: this.now(), boxes };
        return boxes;
      })
      .finally(() => {
        this.listing = null;
      });
    return (await this.listing).get(boxId) ?? 'gone';
  }

  private async once(boxId: string, e: BoxEntry, working: boolean) {
    try {
      // Exec wakes a paused box, which would then cost compute until it idles again: only a box known to run is read.
      const state = await this.stateOf(boxId, working ? this.o.runningMs : 0);
      if (state !== 'running') {
        if (state === 'gone') e.status = 'deleted';
        else if (state === 'paused' || state === 'stopped') e.status = 'paused';
        e.failures = 0;
        e.nextAt = this.now() + NOT_RUNNING_MS;
        return;
      }
      const res = await this.provider.exec(boxId, transcriptReadScript(e.hinted, e.offset, this.o.maxBytes, this.o.firstBytes), { timeoutMs: this.o.execTimeoutMs });
      const read = res.code === 0 ? parseTranscriptRead(res.stdout) : null;
      if (!read) throw new Error(res.code === 0 ? 'unreadable answer' : `exit ${res.code}: ${redact(res.stderr).slice(0, 200)}`);
      this.apply(boxId, e, read);
      e.failures = 0;
      e.nextAt = 0;
      e.readAt = this.now();
    } catch (err) {
      // Keep what is on screen: only the state changes, and the next read waits longer each time.
      e.failures++;
      e.nextAt = this.now() + Math.min(this.o.backoffMs * 2 ** (e.failures - 1), this.o.maxBackoffMs);
      if (e.failures === 1 || e.failures % 20 === 0) console.error(`[cloud] ${boxId}: transcript read failed (${e.failures}):`, redact((err as Error).message));
      e.status = 'failed';
    }
  }

  private apply(boxId: string, e: BoxEntry, read: TranscriptRead) {
    if (read.none) {
      // No file (yet). If one was being read, the box was reset: start over rather than show the old session.
      if (e.file) this.restart(e);
      e.status = 'none';
      return;
    }
    // A different file, or a file that is shorter than what was read (rewritten): read it again from the start.
    if ((e.file && e.file !== read.file) || read.size < e.offset) {
      this.restart(e);
      e.status = 'unread';
      e.startedAt = Number.NEGATIVE_INFINITY; // not held back by the rate cap: the chat is empty until then
      return; // the next read starts from 0
    }
    if (!e.file) {
      e.file = read.file;
      e.sessionId = `box:${boxId}:${path.posix.basename(read.file, '.jsonl')}${e.restarts ? `:${e.restarts}` : ''}`;
    }
    let chunk = read.chunk;
    let consumed = 0;
    // The first read of a long file starts mid-line: drop the partial line.
    if (read.from > 0 && e.offset === 0) {
      const nl = chunk.indexOf('\n');
      const skip = nl < 0 ? chunk : chunk.slice(0, nl + 1);
      consumed += Buffer.byteLength(skip);
      chunk = nl < 0 ? '' : chunk.slice(nl + 1);
    }
    // Whole lines only: a partial last line (or a character cut by the byte limit) is read again next time.
    const last = chunk.lastIndexOf('\n');
    const whole = last < 0 ? '' : chunk.slice(0, last + 1);
    const wholeBytes = Buffer.byteLength(whole);
    // One line longer than a whole read can never complete: step over it instead of waiting forever.
    const stuck = last < 0 && Buffer.byteLength(chunk) >= this.o.maxBytes - 4;
    consumed += stuck ? Buffer.byteLength(chunk) : wholeBytes;
    e.offset = read.from + consumed;
    if (e.offset > read.size) e.offset = read.size;
    if (whole) {
      e.tracker.ingestText(whole);
      e.messages = redactDeep(e.tracker.messages.map((m) => ({ ...m })));
      e.version++;
    }
    e.status = e.messages.length ? 'ok' : 'empty';
  }

  private restart(e: BoxEntry) {
    e.tracker.reset();
    e.restarts++;
    if (e.messages.length) e.version++;
    e.messages = [];
    e.offset = 0;
    e.file = null;
  }
}

/**
 * The wire state of a cloud Session's chat (`CloudSession.chat`): where the chat comes from and, when it is not simply
 * showing messages, why. Pure, so each empty state is one test.
 */
export function chatState(input: { chat: BoxChat; linkState: 'reconnecting' | 'paused' | 'deleted' | 'detached' | null; screenAt: number | null }): CloudChatState {
  const { chat, linkState, screenAt } = input;
  // `readAt` only where the apps say it: it moves with every read, and each move would republish the whole Workspace.
  const base = { ...(chat.status === 'failed' && chat.readAt !== null ? { readAt: chat.readAt } : {}), ...(screenAt !== null ? { screenAt } : {}), ...(chat.failures ? { failures: chat.failures } : {}), ...(chat.failures && chat.nextReadAt ? { nextReadAt: chat.nextReadAt } : {}) };
  const has = chat.messages.length > 0;
  const source: CloudChatState['source'] = has ? 'transcript' : screenAt !== null ? 'screen' : 'none';
  if (linkState === 'deleted' || chat.status === 'deleted') return { source, reason: 'box-deleted', ...base };
  if (linkState === 'paused' || chat.status === 'paused') return { source, reason: 'box-paused', ...base };
  if (chat.status === 'failed') return { source, reason: 'reading-failed', ...base };
  if (has) return linkState ? { source, reason: 'mirror-down', ...base } : { source, ...base };
  if (linkState) return { source, reason: 'mirror-down', ...base };
  if (chat.status === 'none' || chat.status === 'unread') return { source, reason: 'no-transcript', ...base };
  return { source, reason: 'idle-empty', ...base };
}
