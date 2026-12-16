/**
 * The prompt terminal: where every prompt path (Needs-you screen cards `prompts/stuck.ts`, the chat prompt card
 * `prompts/parse.ts` + `prompts/answer.ts`, Session liveness) reads an agent's screen and types its answer.
 *
 * - **A local pane** (no `shephrd_runner=cloud` + `shephrd_box` stamps): herdr, exactly as before (`pane.read`,
 *   `pane.send_keys`, `pane.send_text`). `source: 'pane'`.
 * - **A cloud Session's mirror pane** (Lead or Worker; routed by the pane's stamps, never by `cloudLinkOf`, which stays
 *   null for a while after a drop): **the box first**. One `provider.exec` runs a fixed node script in the box against
 *   the tmux session Claude Code runs in. A read is `capture-pane -p -J`, the last `lines` rows, at most `BOX_MAX_BYTES`
 *   from the box, then redacted and trimmed here (`trimScreen`). An answer is typed by the same kind of exec, which
 *   types only when Claude Code is the tty's foreground process (never into a box shell) and the screen's tail hash is
 *   still the one the caller checked (`TerminalRead.tail`), so nothing is typed into a prompt that changed between the
 *   check and the keys. Keys go as tmux key names from a fixed list, text as `send-keys -H` hex.
 * - **Mirror first, while it is proven** (`tryMirror`): a read goes to the mirror tab (herdr `pane.read`, no exec) only
 *   when every check holds: the link is clear and the foreground is `attached` both before and after the read, a box read
 *   showed the same tail within `MIRROR_FRESH_MS` (`proveMirror`), the screen isn't a partial or a change from the last
 *   box-read prompt, and the mirror hasn't disagreed with the box lately. Anything else, or any error, reads the box. The
 *   mirror is only ever read, never typed into; an answer re-reads the box first (`requireBox`).
 * - **Box unreachable** (exec failed, box not running or unknown, no tmux session): a read falls back to the mirror pane
 *   only when its link is clear (`cloudLinkOf` null) *and* its foreground is positively `attached` (ssh / instabox to
 *   this box, `reattach.ts` `foreground`): `source: 'mirror'`. Anything else is `TerminalUnavailable`. An answer is never
 *   typed into a mirror pane: with no box, it is refused (409).
 *
 * Per box: the state comes from `provider.list` (never wakes a paused box) at most every `BOX_STATE_MS`; concurrent
 * reads share one exec and a read is reused for `READ_TTL_MS` (or a caller's longer `maxAgeMs`); at most
 * `MAX_READS_PER_MIN` read execs a minute (past it a read under `STALE_OK_MS` old is served, else it is refused); writes
 * go through `onBox`, the queue Messages use (`prompt.ts`).
 */
import { createHash } from 'node:crypto';
import type { CloudLink } from '@shephrd/shared';
import { getPane, paneProcessInfo, readPane, sendKeys, sendText } from '../herdr/client.ts';
import { BOX_TOKEN, RUNNER_TOKEN } from '../herdr/model.ts';
import { parseScreen, type ScreenInput } from '../prompts/screen.ts';
import { CLAUDE_FOREGROUND_JS, onBox } from './box-shared.ts';
import { trimScreen } from './last-screen.ts';
import { TMUX_SESSION } from './prework.ts';
import type { BoxProvider } from './provider.ts';
import { foreground } from './reattach.ts';
import { redact } from './secrets.ts';

export type ScreenSource = 'pane' | 'box' | 'mirror';

export interface TerminalRead {
  /** The screen's last rows; redacted and bounded for a box or mirror read. */
  text: string;
  source: ScreenSource;
  at: number;
  /** Hash of the raw last `TAIL_LINES` rows, computed where they were read (in the box for `box`): `input`'s check. */
  tail: string;
}

export type UnavailableCode = 'unreachable' | 'no_session' | 'no_agent' | 'changed' | 'rate_limited';

/** Nothing trustworthy to read, or nowhere safe to type: the routes answer 409 with `message`. */
export class TerminalUnavailable extends Error {
  readonly status = 409;
  code: UnavailableCode;
  constructor(code: UnavailableCode, message: string) {
    super(message);
    this.code = code;
  }
}

export interface ReadOptions {
  /** Rows wanted. Default 60. */
  lines?: number;
  /** Serve a cached box read up to this old (a menu watch can live with 15 s). Default `READ_TTL_MS`. */
  maxAgeMs?: number;
  /** Never the mirror tab: the answer path types against a tail the box itself computed. */
  requireBox?: boolean;
}

export interface PromptTerminal {
  read(paneId: string, opts?: ReadOptions): Promise<TerminalRead>;
  /**
   * Type `steps` (prompts/screen.ts `ScreenInput`). For a cloud pane only into its box, and only while its screen tail is
   * still `expectTail`; throws `TerminalUnavailable` otherwise. A local pane ignores `expectTail`, as before.
   */
  input(paneId: string, steps: ScreenInput[], expectTail: string): Promise<{ source: ScreenSource }>;
  /** The box a pane mirrors, or null for a local pane. */
  boxOf(paneId: string): Promise<string | null>;
}

export interface TerminalDeps {
  /** The pane's herdr stamps. */
  tokens(paneId: string): Promise<Record<string, string>>;
  provider(): BoxProvider | Promise<BoxProvider>;
  /** `cloud/session.ts` `cloudLinkOf`. */
  link(paneId: string): CloudLink | null | Promise<CloudLink | null>;
  /** True only when the mirror pane's foreground is the ssh to `boxId` (`reattach.ts` `foreground` = `attached`). */
  mirrorAttached(paneId: string, boxId: string): Promise<boolean>;
  herdr: {
    read(paneId: string, lines: number): Promise<string>;
    keys(paneId: string, keys: string[]): Promise<void>;
    text(paneId: string, text: string): Promise<void>;
  };
  now(): number;
}

export const READ_TTL_MS = 1500;
export const STALE_OK_MS = 10_000;
export const MAX_READS_PER_MIN = 40;
export const BOX_STATE_MS = 30_000;
/** A mirror read is trusted for this long after a box read showed the same screen tail. */
export const MIRROR_FRESH_MS = 60_000;
/** Every this-many mirror reads, the box is read again (and the proof renewed or lost). */
export const MIRROR_BOX_EVERY = 10;
/** After the mirror disagreed with the box, it isn't read for this long. */
export const MIRROR_UNTRUSTED_MS = 5 * 60_000;
export const BOX_MAX_BYTES = 32 * 1024;
export const TAIL_LINES = 30;
const EXEC_TIMEOUT_MS = 15_000;
const MARK = 'SHEPHRD_TERM ';

/** herdr key names (what `inputFor` produces) → tmux key names. Nothing else is ever sent as a key. */
export const BOX_KEYS: Readonly<Record<string, string>> = {
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  enter: 'Enter',
  esc: 'Escape',
  tab: 'Tab',
  'shift+tab': 'BTab',
};

/** The tail hash: the last `TAIL_LINES` rows, right-trimmed. The box script computes the same thing. */
export const tailHash = (screen: string): string =>
  createHash('sha1')
    .update(screen.replace(/\s+$/, '').split('\n').slice(-TAIL_LINES).map((l) => l.replace(/\s+$/, '')).join('\n'))
    .digest('hex');

/** Newlines and tabs stay; other control characters go, so text can never become a key press (as `prompt.ts`). */
const cleanText = (text: string) => text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

type BoxStep = { keys: string[] } | { hex: string[] };

/** `ScreenInput` as box steps: keys renamed for tmux (an unknown name throws before anything runs), text as hex. */
export function boxSteps(steps: ScreenInput[]): BoxStep[] {
  return steps.map((s) => {
    if ('text' in s) return { hex: [...Buffer.from(cleanText(s.text))].map((b) => b.toString(16).padStart(2, '0')) };
    return {
      keys: s.keys.map((k) => {
        const name = Object.hasOwn(BOX_KEYS, k) ? BOX_KEYS[k] : undefined;
        if (!name) throw new Error(`no box key for ${JSON.stringify(k)}`);
        return name;
      }),
    };
  });
}

/** Runs in the box (node, as `prompt.ts`'s script does). Its argument comes in base64 JSON: nothing is shell or source. */
const BOX_JS = String.raw`
const { execFileSync } = require('child_process');
const fs = require('fs'), path = require('path'), crypto = require('crypto');
const a = JSON.parse(Buffer.from(fs.readFileSync(process.argv[2], 'utf8'), 'base64').toString('utf8'));
const done = (v) => { console.log('SHEPHRD_TERM ' + JSON.stringify(v)); process.exit(0); };
const run = (cmd, args) => execFileSync(cmd, args, { input: '', encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 10000, maxBuffer: 8 << 20 });
const KEYS = new Set(${JSON.stringify(Object.values(BOX_KEYS))});
let pane, tty;
try {
  [pane, tty] = run('tmux', ['display-message', '-p', '-t', '=' + a.session + ':', '#{pane_id} #{pane_tty}']).trim().split(' ');
} catch {}
if (!pane || !tty) done({ ok: false, reason: 'no_session' });
${CLAUDE_FOREGROUND_JS}
const rows = (s) => s.replace(/\s+$/, '').split('\n');
const tailOf = (s) => crypto.createHash('sha1').update(rows(s).slice(-${TAIL_LINES}).map((l) => l.replace(/\s+$/, '')).join('\n')).digest('hex');
const capture = () => {
  const s = rows(run('tmux', ['capture-pane', '-p', '-J', '-t', pane, '-S', String(-a.lines)])).slice(-a.lines).join('\n');
  const b = Buffer.from(s);
  return b.length > a.maxBytes ? b.subarray(b.length - a.maxBytes).toString('utf8') : s;
};
let screen;
try { screen = capture(); } catch { done({ ok: false, reason: 'no_session' }); }
const agent = agentUp();
if (a.mode === 'read') done({ ok: true, agent, tail: tailOf(screen), text: screen });
if (!agent) done({ ok: false, reason: 'no_agent' });
if (tailOf(screen) !== a.expectTail) done({ ok: false, reason: 'changed' });
try {
  for (const s of a.steps) for (const k of s.keys || []) if (!KEYS.has(k)) done({ ok: false, reason: 'error', detail: 'not a key: ' + k });
  // Scrolled back (copy mode) the pane would eat the keys.
  if (run('tmux', ['display-message', '-p', '-t', pane, '#{pane_in_mode}']).trim() !== '0') run('tmux', ['send-keys', '-t', pane, '-X', 'cancel']);
  for (const s of a.steps) {
    if (s.keys) run('tmux', ['send-keys', '-t', pane, ...s.keys]);
    else if (s.hex && s.hex.length) run('tmux', ['send-keys', '-t', pane, '-H', ...s.hex]);
  }
  done({ ok: true });
} catch (err) {
  done({ ok: false, reason: 'error', detail: String(err && err.message).slice(0, 300) });
}
`;

type BoxArg = { mode: 'read'; lines: number } | { mode: 'input'; lines: number; expectTail: string; steps: BoxStep[] };

/** The exec script for one read or one answer. Exported for the test. */
export function boxTerminalScript(arg: BoxArg, session = TMUX_SESSION): string {
  const full = { ...arg, session, maxBytes: BOX_MAX_BYTES };
  return `t=$(mktemp -d) || exit 1
trap 'rm -rf "\${t:?}"' EXIT
cat > "$t/t.cjs" <<'SHEPHRD_TERM_JS_EOF'
${BOX_JS}
SHEPHRD_TERM_JS_EOF
printf %s '${Buffer.from(JSON.stringify(full)).toString('base64')}' > "$t/arg"
node "$t/t.cjs" "$t/arg"
`;
}

type Verdict =
  | { ok: true; agent?: boolean; tail?: string; text?: string }
  | { ok: false; reason: 'no_session' | 'no_agent' | 'changed' | 'error'; detail?: string };

function verdictOf(stdout: string): Verdict | null {
  const line = stdout.split('\n').findLast((l) => l.startsWith(MARK));
  if (!line) return null;
  try {
    return JSON.parse(line.slice(MARK.length)) as Verdict;
  } catch {
    return null;
  }
}

const UNREACHABLE = "Couldn't reach this Session's box";
const NO_AGENT = "Claude Code isn't running in this Session's box, so nothing was typed.";
const CHANGED = "The prompt changed on the agent's screen. Look at it again.";

interface BoxState {
  state: { running: boolean; why: string; at: number } | null;
  cache: { read: TerminalRead; lines: number } | null;
  inflight: Promise<TerminalRead> | null;
  /** Exec reads in the last minute (timestamps). */
  reads: number[];
  /** When a box read last showed the mirror's tail unchanged, and how many mirror reads were served since. */
  proof: { at: number; served: number } | null;
  untrustedUntil: number;
  /** The last box read's text: a mirror that no longer matches a prompt seen there goes back to the box. */
  last: string | null;
}

export function createPromptTerminal(over: Partial<TerminalDeps> = {}): PromptTerminal & { forgetBox(boxId: string): void } {
  const deps: TerminalDeps = { ...liveDeps(), ...over, herdr: { ...liveDeps().herdr, ...over.herdr } };
  const boxes = new Map<string, BoxState>();
  /** Cloud stamps never go away from a pane, so a positive answer is kept; a local one is asked again every time. */
  const known = new Map<string, string>();

  const stateOf = (boxId: string): BoxState => {
    let s = boxes.get(boxId);
    if (!s) boxes.set(boxId, (s = { state: null, cache: null, inflight: null, reads: [], proof: null, untrustedUntil: 0, last: null }));
    return s;
  };

  async function boxOf(paneId: string): Promise<string | null> {
    const hit = known.get(paneId);
    if (hit) return hit;
    const t = await deps.tokens(paneId);
    const box = t[RUNNER_TOKEN] === 'cloud' && t[BOX_TOKEN] ? t[BOX_TOKEN] : null;
    if (box) known.set(paneId, box);
    return box;
  }

  /** Whether the box runs, from the provider's list (no exec, so a paused box stays asleep). */
  async function running(boxId: string, s: BoxState): Promise<{ running: boolean; why: string }> {
    const now = deps.now();
    if (s.state && now - s.state.at < BOX_STATE_MS) return s.state;
    let next: { running: boolean; why: string };
    try {
      const b = (await (await deps.provider()).list({})).find((x) => x.id === boxId);
      next = !b ? { running: false, why: `${UNREACHABLE} (${boxId}): it isn't in the provider's list.` } : b.state === 'running' ? { running: true, why: '' } : { running: false, why: `This Session's box is ${b.state}.` };
    } catch (err) {
      next = { running: false, why: `${UNREACHABLE} (${boxId}): ${redact((err as Error).message).slice(0, 200)}` };
    }
    s.state = { ...next, at: now };
    return next;
  }

  async function exec(boxId: string, arg: BoxArg): Promise<Verdict | { unreachable: string }> {
    const provider = await deps.provider();
    const out = await provider.exec(boxId, boxTerminalScript(arg), { timeoutMs: EXEC_TIMEOUT_MS }).catch((err: Error) => ({ code: 1, stdout: '', stderr: err.message }));
    const v = verdictOf(out.stdout);
    if (v) return v;
    const why = redact(out.stderr).trim().split('\n').at(-1)?.slice(0, 200);
    return { unreachable: `${UNREACHABLE} (${boxId})${why ? `: ${why}` : ''}.` };
  }

  /** One exec read of the box, or why there is none. */
  async function readBox(boxId: string, lines: number): Promise<TerminalRead> {
    const s = stateOf(boxId);
    const up = await running(boxId, s);
    if (!up.running) throw new TerminalUnavailable('unreachable', up.why);
    const now = deps.now();
    s.reads = s.reads.filter((t) => now - t < 60_000);
    if (s.reads.length >= MAX_READS_PER_MIN) {
      if (s.cache && now - s.cache.read.at < STALE_OK_MS) return s.cache.read;
      throw new TerminalUnavailable('rate_limited', "This Session's box was read too often in the last minute; try again shortly.");
    }
    s.reads.push(now);
    const v = await exec(boxId, { mode: 'read', lines });
    if ('unreachable' in v) {
      s.state = null; // look at the box's state again next time
      throw new TerminalUnavailable('unreachable', v.unreachable);
    }
    if (!v.ok) {
      if (v.reason === 'no_session') throw new TerminalUnavailable('no_session', "This Session's box has no terminal session: Claude Code isn't running there.");
      throw new TerminalUnavailable('unreachable', `${UNREACHABLE} (${boxId}): ${redact(v.detail ?? v.reason)}`);
    }
    if (v.agent === false) throw new TerminalUnavailable('no_agent', "Claude Code isn't running in this Session's box: its terminal is a shell.");
    const read: TerminalRead = { text: trimScreen(v.text ?? ''), source: 'box', at: deps.now(), tail: v.tail ?? tailHash(v.text ?? '') };
    s.cache = { read, lines };
    s.last = read.text;
    return read;
  }

  /** Whether the pane is cloud-linked clear and its foreground is positively the ssh to this box. Errors are `false`. */
  async function mirrorSound(paneId: string, boxId: string): Promise<boolean> {
    try {
      return !(await deps.link(paneId)) && (await deps.mirrorAttached(paneId, boxId));
    } catch {
      return false;
    }
  }

  /** A mirror read, or null when any check says to read the box. Never throws, never types. */
  async function tryMirror(paneId: string, boxId: string, s: BoxState, lines: number): Promise<TerminalRead | null> {
    const now = deps.now();
    if (now < s.untrustedUntil || !s.proof || now - s.proof.at >= MIRROR_FRESH_MS || s.proof.served >= MIRROR_BOX_EVERY - 1) return null;
    if (!(await mirrorSound(paneId, boxId))) {
      s.proof = null; // the tab dropped or isn't ours: whatever it shows next has to be proven again
      return null;
    }
    let raw: string | null;
    try {
      raw = await deps.herdr.read(paneId, lines);
    } catch {
      return null;
    }
    // The drop can land between the check and the read: the same checks again, and the text is only kept if they agree.
    if (!(await mirrorSound(paneId, boxId))) {
      s.proof = null;
      return null;
    }
    if (!raw || raw.split('\n').filter((l) => l.trim()).length < 3) return null;
    // A prompt the box showed that the tab now shows differently (gone, cut off, wrapped): the box decides.
    if (s.last !== null) {
      const before = parseScreen(s.last);
      if (before.kind !== 'unknown' && parseScreen(raw).fingerprint !== before.fingerprint) return null;
    }
    s.proof.served++;
    return { text: trimScreen(raw), source: 'mirror', at: now, tail: tailHash(raw) };
  }

  /** After a box read: does the mirror show the same tail? Equal renews the proof; a different tail distrusts the tab for a while. */
  async function proveMirror(paneId: string, boxId: string, s: BoxState, boxRead: TerminalRead, lines: number): Promise<void> {
    if (!(await mirrorSound(paneId, boxId))) return void (s.proof = null);
    const raw = await deps.herdr.read(paneId, lines).catch(() => null);
    if (raw === null || !(await mirrorSound(paneId, boxId))) return void (s.proof = null);
    if (tailHash(raw) === boxRead.tail) s.proof = { at: deps.now(), served: 0 };
    else {
      s.proof = null;
      s.untrustedUntil = deps.now() + MIRROR_UNTRUSTED_MS;
    }
  }

  async function read(paneId: string, opts: ReadOptions = {}): Promise<TerminalRead> {
    const lines = opts.lines ?? 60;
    const boxId = await boxOf(paneId);
    if (!boxId) {
      const text = await deps.herdr.read(paneId, lines);
      return { text, source: 'pane', at: deps.now(), tail: tailHash(text) };
    }
    const s = stateOf(boxId);
    const maxAge = opts.maxAgeMs ?? READ_TTL_MS;
    if (s.cache && s.cache.lines >= lines && deps.now() - s.cache.read.at < maxAge) return s.cache.read;
    if (!opts.requireBox) {
      const m = await tryMirror(paneId, boxId, s, lines);
      if (m) return m;
    }
    try {
      const shared = !!s.inflight;
      if (!s.inflight) s.inflight = readBox(boxId, lines).finally(() => (s.inflight = null));
      const r = await s.inflight;
      if (!shared) await proveMirror(paneId, boxId, s, r, lines).catch(() => void (s.proof = null));
      return r;
    } catch (err) {
      if (opts.requireBox || !(err instanceof TerminalUnavailable) || (err.code !== 'unreachable' && err.code !== 'no_session')) throw err;
      // The box can't be read. The mirror tab is a read-only fallback, and only while it is attached to this box.
      if ((await deps.link(paneId)) || !(await deps.mirrorAttached(paneId, boxId).catch(() => false))) throw err;
      const raw = await deps.herdr.read(paneId, lines).catch(() => null);
      if (raw === null) throw err;
      return { text: trimScreen(raw), source: 'mirror', at: deps.now(), tail: tailHash(raw) };
    }
  }

  async function input(paneId: string, steps: ScreenInput[], expectTail: string): Promise<{ source: ScreenSource }> {
    const boxId = await boxOf(paneId);
    if (!boxId) {
      for (const step of steps) {
        if ('text' in step) await deps.herdr.text(paneId, step.text);
        else await deps.herdr.keys(paneId, step.keys);
      }
      return { source: 'pane' };
    }
    // Never the mirror pane: with no box to type into, the answer is refused.
    const box = boxSteps(steps);
    const s = stateOf(boxId);
    const up = await running(boxId, s);
    if (!up.running) throw new TerminalUnavailable('unreachable', `${(await deps.link(paneId))?.detail ?? up.why} Nothing was typed.`);
    return onBox(boxId, async () => {
      const v = await exec(boxId, { mode: 'input', lines: 60, expectTail, steps: box });
      s.cache = null; // what is on screen now is news
      if ('unreachable' in v) {
        s.state = null;
        throw new TerminalUnavailable('unreachable', `${v.unreachable} Nothing was typed.`);
      }
      if (v.ok) return { source: 'box' as const };
      if (v.reason === 'changed') throw new TerminalUnavailable('changed', CHANGED);
      if (v.reason === 'no_agent' || v.reason === 'no_session') throw new TerminalUnavailable('no_agent', NO_AGENT);
      throw new TerminalUnavailable('unreachable', `Typing into this Session's box failed: ${redact(v.detail ?? 'unknown error')}`);
    });
  }

  return { read, input, boxOf, forgetBox: (boxId) => boxes.delete(boxId) };
}

function liveDeps(): TerminalDeps {
  // `session.ts` is loaded lazily: importing it starts nothing, but it pulls in the whole cloud runtime.
  const session = () => import('./session.ts');
  return {
    tokens: async (paneId) => (await getPane(paneId)).tokens ?? {},
    provider: async () => (await session()).cloud().boxes.provider,
    link: async (paneId) => (await session()).cloudLinkOf(paneId),
    mirrorAttached: async (paneId, boxId) => foreground(await paneProcessInfo(paneId), boxId) === 'attached',
    herdr: { read: readPane, keys: sendKeys, text: sendText },
    now: Date.now,
  };
}

/** The one terminal: stuck.ts, parse.ts, answer.ts and liveness share it, and with it each box's cache and budget. */
export const promptTerminal = createPromptTerminal();

