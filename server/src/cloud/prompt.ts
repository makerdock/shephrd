/**
 * Messages to an agent's pane, cloud mirrors included. Every "type this into that agent" goes through `promptPane`:
 *
 * - **Local pane**: herdr's `agent.prompt`, and nothing else. An agent started with its brief on argv (every Session) is
 *   "not an active named agent" to it through its whole first turn, until `agent.start`'s 60 s run out or the turn ends
 *   (`launch_pending`), so that one refusal is waited out (`promptLocal`) by asking again. herdr gives it the same code
 *   as "no longer the pane foreground process" (`agent_not_ready`), so the two are told apart by `launchPending`, never
 *   by the message text. Its checks (the agent is the pane's foreground process, it isn't blocked) are what keeps a
 *   Message from being typed into a shell, and nothing here gets around them. Delivery has proof of life
 *   (`promptAgent`): `picked_up` once herdr sees the agent working, `unconfirmed` when it doesn't by `LOCAL_CONFIRM_MS`.
 * - **Cloud mirror pane** (stamped `shephrd_runner=cloud` + `shephrd_box`): never through the pane. Its foreground process
 *   is the `ssh` of `instabox ssh`, so `agent.prompt` always refuses it ("is no longer the pane foreground process"),
 *   and raw `pane.send_text` would type into the Mac's shell once that ssh drops. The Message goes into the box over the
 *   provider's exec: into the pane of the box's tmux session, where the same checks are made for real (Claude Code is
 *   in the foreground, no menu is open), as a bracketed paste plus Enter. The mirror shows it like anything typed there.
 *
 * Cloud delivery is confirmed, not assumed: the script waits until Claude Code's own transcript has the Message, as a user
 * turn, or as a queued one when the agent is mid-turn. It throws a `HerdrError` otherwise:
 * `box_unreachable` (exec failed), `box_no_agent`, `agent_blocked`, `box_unconfirmed` (typed, never seen).
 */
import { randomBytes } from 'node:crypto';
import { HerdrError, getPane, launchPending, promptAgent, type PromptDelivery } from '../herdr/client.ts';
import { BOX_TOKEN, RUNNER_TOKEN } from '../herdr/model.ts';
import { shipUploads } from './box-uploads.ts';
import { TMUX_SESSION } from './prework.ts';
import type { BoxProvider } from './provider.ts';
import { CLAUDE_FOREGROUND_JS, onBox } from './box-shared.ts';
import { redact } from './secrets.ts';
import { cloud, cloudActed, reconnectBeforeInput } from './session.ts';

/** How long the script waits in the box for the transcript to show the Message. */
export const CONFIRM_MS = 8_000;
const EXEC_TIMEOUT_MS = 30_000;

const MARK = 'SHEPHRD_PROMPT ';

type Verdict = { ok: true; how: 'transcript' | 'screen' } | { ok: false; reason: 'no_session' | 'no_agent' | 'menu' | 'unconfirmed' | 'error'; detail?: string };

/**
 * Newlines and tabs stay; other control characters go. An ESC in the text could end the bracketed paste early and turn
 * the rest into key presses.
 */
export const cleanPrompt = (text: string) => text.replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '');

/**
 * Runs in the box (node, as the hooks do). `text` and ids come in base64 JSON, so nothing in the Message is ever shell
 * or source. Plain CommonJS.
 */
const BOX_JS = String.raw`
const { execFileSync } = require('child_process');
const fs = require('fs'), os = require('os'), path = require('path');
const a = JSON.parse(Buffer.from(fs.readFileSync(process.argv[2], 'utf8'), 'base64').toString('utf8'));
const done = (v) => { console.log('SHEPHRD_PROMPT ' + JSON.stringify(v)); process.exit(0); };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const run = (cmd, args, input) => execFileSync(cmd, args, { input: input === undefined ? '' : input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'], timeout: 10000 });
let pane, tty;
try {
  [pane, tty] = run('tmux', ['display-message', '-p', '-t', '=' + a.session + ':', '#{pane_id} #{pane_tty}']).trim().split(' ');
} catch {}
if (!pane || !tty) done({ ok: false, reason: 'no_session' });

${CLAUDE_FOREGROUND_JS}
if (!agentUp()) done({ ok: false, reason: 'no_agent' });

const screen = () => { try { return run('tmux', ['capture-pane', '-p', '-t', pane]); } catch { return ''; } };
// A dialog waiting for a choice (trust, permission, AskUserQuestion): Enter would pick its option.
const menu = (s) => /(enter|↵) to (confirm|select|continue|submit)\b|\besc to (cancel|reject|exit|close)\b/i.test(s.replace(/\s+$/, '').split('\n').slice(-6).join('\n'));
if (menu(screen())) done({ ok: false, reason: 'menu' });

// What is in the input box now: the prompt line right under a rule, '' when there is none (a screen replaced it).
const composer = (s) => {
  const ls = s.split('\n');
  const at = ls.findLastIndex((l, i) => /^\s*[❯>!]/.test(l) && /─{10}/.test(ls[i - 1] || ''));
  return at < 0 ? '' : squash(ls[at]);
};
const squash = (s) => s.replace(/\s+/g, '');
const want = squash(a.text.replace(/^[!#]/, ''));
const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
const files = () => {
  const out = [];
  let dirs = [];
  try { dirs = fs.readdirSync(root); } catch {}
  for (const d of dirs) {
    let names = [];
    try { names = fs.readdirSync(path.join(root, d)); } catch {}
    for (const n of names) if (n.endsWith('.jsonl')) out.push(path.join(root, d, n));
  }
  return out;
};
const size = (f) => { try { return fs.statSync(f).size; } catch { return 0; } };
const before = new Map(files().map((f) => [f, size(f)]));
// What you typed, as Claude Code writes it: a user turn's text, or the queue while a turn runs. Tool results don't count.
const said = (e) => {
  if (e.type === 'queue-operation') return [e.content];
  if (e.type === 'attachment') return [e.attachment && e.attachment.prompt];
  if (e.type !== 'user' || !e.message) return [];
  const c = e.message.content;
  return typeof c === 'string' ? [c] : Array.isArray(c) ? c.filter((b) => b && b.type === 'text').map((b) => b.text) : [];
};
// Appends are whole lines, but a read can still catch half of one: start over from the old size every time.
const inTranscript = () => files().some((f) => {
  const from = before.get(f) || 0, n = size(f) - from;
  if (n <= 0) return false;
  const buf = Buffer.alloc(n);
  const fd = fs.openSync(f, 'r');
  try { fs.readSync(fd, buf, 0, n, from); } finally { fs.closeSync(fd); }
  return buf.toString('utf8').split('\n').some((l) => {
    let e;
    try { e = JSON.parse(l); } catch { return false; }
    return said(e).some((t) => typeof t === 'string' && squash(t).includes(want));
  });
});

try {
  // Scrolled back (copy mode) the pane would eat the keys.
  if (run('tmux', ['display-message', '-p', '-t', pane, '#{pane_in_mode}']).trim() !== '0') run('tmux', ['send-keys', '-t', pane, '-X', 'cancel']);
  run('tmux', ['load-buffer', '-b', a.buffer, '-'], a.text);
  run('tmux', ['paste-buffer', '-p', '-d', '-b', a.buffer, '-t', pane]);
  sleep(300);
  // The paste may have been the moment Claude exited or opened a dialog: look again before Enter.
  if (!agentUp()) done({ ok: false, reason: 'no_agent' });
  if (menu(screen())) done({ ok: false, reason: 'menu', detail: 'pasted' });
  run('tmux', ['send-keys', '-t', pane, 'Enter']);
  const end = Date.now() + a.confirmMs;
  let again = Date.now() + Math.min(3000, a.confirmMs / 2);
  while (Date.now() < end) {
    if (inTranscript()) done({ ok: true, how: 'transcript' });
    // A slash command is run by Claude Code and may never be written down: it was taken once it left the composer.
    const s = screen();
    if (a.text.startsWith('/') && Date.now() > again && !composer(s).includes(want.slice(0, 60))) done({ ok: true, how: 'screen' });
    // A slow box can still be taking the paste when Enter lands, and lose it. Enter on an empty composer does nothing.
    if (again && Date.now() > again && !a.text.startsWith('/')) {
      again = 0;
      if (agentUp() && !menu(s)) run('tmux', ['send-keys', '-t', pane, 'Enter']);
    }
    sleep(250);
  }
  done({ ok: false, reason: 'unconfirmed' });
} catch (err) {
  done({ ok: false, reason: 'error', detail: String(err && err.message).slice(0, 300) });
}
`;

/** The exec script that types `text` into the box's Claude Code and confirms it. Exported for the test. */
export function boxPromptScript(text: string, opts: { confirmMs?: number; session?: string } = {}): string {
  const arg = { text, session: opts.session ?? TMUX_SESSION, buffer: `shephrd-${randomBytes(6).toString('hex')}`, confirmMs: opts.confirmMs ?? CONFIRM_MS };
  // The Message is in the script (stdin), never on an argv, here or in the box.
  return `t=$(mktemp -d) || exit 1
trap 'rm -rf "\${t:?}"' EXIT
cat > "$t/p.cjs" <<'SHEPHRD_JS_EOF'
${BOX_JS}
SHEPHRD_JS_EOF
printf %s '${Buffer.from(JSON.stringify(arg)).toString('base64')}' > "$t/arg"
node "$t/p.cjs" "$t/arg"
`;
}

function verdictOf(stdout: string): Verdict | null {
  const line = stdout.split('\n').findLast((l) => l.startsWith(MARK));
  if (!line) return null;
  try {
    return JSON.parse(line.slice(MARK.length)) as Verdict;
  } catch {
    return null;
  }
}

/** Type `text` into the box's Claude Code and return once it is confirmed there; throws a `HerdrError` saying why not. */
export async function promptBox(provider: BoxProvider, boxId: string, raw: string): Promise<void> {
  // Uploads the Message names are this server's paths: copy them in and point the Message at the box's copies.
  const text = await shipUploads(provider, boxId, raw);
  // One writer per box (box-shared.ts): a prompt answer's keys (box-terminal.ts) never interleave with this paste.
  return onBox(boxId, () => deliver(provider, boxId, text));
}

async function deliver(provider: BoxProvider, boxId: string, raw: string): Promise<void> {
  const text = cleanPrompt(raw);
  const out = await provider.exec(boxId, boxPromptScript(text), { timeoutMs: EXEC_TIMEOUT_MS }).catch((err: Error) => ({ code: 1, stdout: '', stderr: err.message }));
  const v = verdictOf(out.stdout);
  if (!v) {
    const why = redact(out.stderr).trim().split('\n').at(-1)?.slice(0, 200);
    throw new HerdrError('box_unreachable', `Couldn't reach this Session's box (${boxId})${why ? `: ${why}` : ''}. The message wasn't confirmed as delivered.`);
  }
  if (v.ok) return;
  switch (v.reason) {
    case 'no_session':
    case 'no_agent':
      throw new HerdrError('box_no_agent', "Claude Code isn't running in this Session's box any more. The message was not sent.");
    case 'menu':
      throw new HerdrError('agent_blocked', `The agent in this Session's box is waiting on a prompt; answer that first. The message was ${v.detail ? 'typed but not submitted' : 'not sent'}.`);
    case 'unconfirmed':
      throw new HerdrError('box_unconfirmed', "The message was typed into this Session's box, but its agent hasn't taken it. Check its chat before sending it again.");
    default:
      throw new HerdrError('box_error', `Typing into this Session's box failed: ${redact(v.detail ?? 'unknown error')}`);
  }
}

/** The box a pane mirrors, or null for a local pane (herdr errors included: herdr then judges the pane itself). */
async function mirrorOf(paneId: string): Promise<{ box: string; blocked: boolean } | null> {
  const pane = await getPane(paneId).catch(() => null);
  const t = pane?.tokens ?? {};
  const box = t[RUNNER_TOKEN] === 'cloud' ? t[BOX_TOKEN] : undefined;
  return box ? { box, blocked: pane!.agent_status === 'blocked' } : null;
}

/** How long a Message waits out a launch: the app's calls (its HTTP timeout is 15 s), and an agent's tools (the whole 60 s). */
export const APP_LAUNCH_WAIT_MS = 10_000;
export const TOOL_LAUNCH_WAIT_MS = 65_000;

/** How long a local Message waits for proof that the agent picked it up: the same as a box's (`CONFIRM_MS`). */
export const LOCAL_CONFIRM_MS = CONFIRM_MS;

/**
 * `agent.prompt` (with proof of life), asked again while herdr says the agent is still launching. Every try goes through
 * herdr's checks. Classified by code: `agent_not_ready` is retried only while `launchPending` says so; otherwise one last
 * try (a launch that ended between the two calls) and herdr's answer stands.
 */
async function promptLocal(paneId: string, text: string, waitMs: number, confirmMs: number, pollMs = 1000): Promise<PromptDelivery> {
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      return await promptAgent(paneId, text, { confirmMs });
    } catch (err) {
      if ((err as HerdrError).code !== 'agent_not_ready') throw err;
      if (!(await launchPending(paneId))) return promptAgent(paneId, text, { confirmMs });
      if (Date.now() >= deadline) throw new HerdrError('agent_starting', 'The agent is still starting its first turn and takes no messages yet. The message was not sent; send it again in a minute.');
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }
}

export interface PromptOptions {
  /** How long to wait for a local agent that is still launching. Default `APP_LAUNCH_WAIT_MS`. */
  launchWaitMs?: number;
  /** How long to wait for a local agent to be seen picking the Message up. Default `LOCAL_CONFIRM_MS`. */
  confirmMs?: number;
  provider?: () => BoxProvider;
}

/**
 * Send an agent a Message: into its pane, or into its box when the pane is a cloud mirror. Throws when it wasn't taken;
 * otherwise says whether it was seen picked up (`PromptDelivery`). A box only ever answers `picked_up`: anything less
 * throws (`box_unconfirmed`).
 */
export async function promptPane(paneId: string, text: string, opts: PromptOptions = {}): Promise<PromptDelivery> {
  const mirror = await mirrorOf(paneId);
  if (!mirror) return promptLocal(paneId, text, opts.launchWaitMs ?? APP_LAUNCH_WAIT_MS, opts.confirmMs ?? LOCAL_CONFIRM_MS);
  // As herdr refuses a blocked local agent: typing would answer its prompt.
  if (mirror.blocked) throw new HerdrError('agent_blocked', `agent ${paneId} is blocked and requires interactive input`);
  // A detached tab is put back first, so the user's next look at it is the live session; the Message itself goes over exec.
  await reconnectBeforeInput(paneId).catch(() => false);
  await promptBox(opts.provider?.() ?? cloud().boxes.provider, mirror.box, text);
  cloudActed(paneId);
  return 'picked_up';
}
