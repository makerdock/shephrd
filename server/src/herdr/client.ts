import net from 'node:net';
import { EventEmitter } from 'node:events';
import { config } from '../config.ts';
import type { HerdrSnapshot, RawHerdrSnapshot } from './types.ts';
import { HARNESS_TOKEN, normalizeSnapshot } from './model.ts';

/**
 * Minimal client for herdr's socket API.
 *
 * Wire format: newline-delimited JSON. Each request opens its own connection and gets a single
 * `{id, result}` or `{id, error}` line back; `events.subscribe` keeps its connection open and
 * streams `{event, data}` lines after `subscription_started`.
 */

export class HerdrError extends Error {
  code: string;
  /** For `code: 'socket'`: node's errno (`ENOENT`, `ECONNREFUSED`, …), when it gave one. */
  errno?: string;
  constructor(code: string, message: string, errno?: string) {
    super(message);
    this.code = code;
    if (errno) this.errno = errno;
  }
}

/**
 * Whether a failure is herdr going away mid-request (it restarted, or closed the socket before reading our line): a
 * write `EPIPE`, `ECONNRESET`, or a connection `closed` with no reply. Expected and transient; the next refresh retries.
 */
export function isHerdrDisconnect(err: unknown): boolean {
  if (!(err instanceof HerdrError)) return false;
  if (err.code === 'closed') return true;
  return err.code === 'socket' && (err.errno === 'EPIPE' || err.errno === 'ECONNRESET');
}

let seq = 0;

export function request<T = unknown>(
  method: string,
  params: Record<string, unknown> = {},
  timeoutMs = 10_000,
  /** Another herdr socket than Shephrd's own (tests, an isolated herdr session). */
  socketPath = config.herdrSocket,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const id = `shephrd:${++seq}`;
    const sock = net.createConnection(socketPath);
    let buf = '';
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.destroy();
      fn();
    };
    const timer = setTimeout(
      () => finish(() => reject(new HerdrError('timeout', `herdr ${method} timed out`))),
      timeoutMs,
    );
    sock.on('connect', () => sock.write(JSON.stringify({ id, method, params }) + '\n'));
    // Decode as a stream: a multi-byte character split across two chunks must not become U+FFFD (it garbled "—").
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        const msg = JSON.parse(line);
        if (msg.id !== id) continue;
        if (msg.error) {
          const code = msg.error.code ?? 'error';
          finish(() => reject(new HerdrError(code, msg.error.message ?? code)));
        } else {
          finish(() => resolve(msg.result as T));
        }
      }
    });
    sock.on('error', (err: NodeJS.ErrnoException) => finish(() => reject(new HerdrError('socket', err.message, err.code))));
    sock.on('close', () =>
      finish(() => reject(new HerdrError('closed', `herdr closed the connection during ${method}`))),
    );
  });
}

/** herdr's `ping` reply: proof a live server is answering on the socket. */
export interface HerdrPong {
  type: 'pong';
  version: string;
  protocol: number;
}

/**
 * `ping`: whether a herdr server answers on the socket. A socket error carries node's errno (`HerdrError.errno`:
 * `ENOENT`, `ECONNREFUSED`), which `herdr/autostart.ts` reads to tell "no server" from "a server that isn't answering".
 */
export async function ping(timeoutMs = 2000, socketPath = config.herdrSocket): Promise<HerdrPong> {
  return request<HerdrPong>('ping', {}, timeoutMs, socketPath);
}

export async function getSnapshot(): Promise<HerdrSnapshot> {
  const res = await request<{ snapshot: RawHerdrSnapshot }>('session.snapshot');
  return normalizeSnapshot(res.snapshot);
}

/**
 * A pane's latest text: its last `lines` lines of scrollback (`recent_unwrapped`), or, when that is blank, what it
 * shows now (`visible`). A full-screen TUI on the terminal's alternate screen has no scrollback: Codex draws its
 * startup screens (folder trust, hook review) there, and `recent_unwrapped` returned "" for them. Every screen reader
 * (startup answers, stuck-prompt cards, `deliverWhenReady`) then saw no prompt, and the idea's Codex jobs sat on it.
 */
export async function readPane(paneId: string, lines = 200, socketPath = config.herdrSocket): Promise<string> {
  const read = async (source: 'recent_unwrapped' | 'visible') =>
    (await request<{ read: { text: string } }>('pane.read', { pane_id: paneId, source, lines }, 10_000, socketPath)).read.text;
  const recent = await read('recent_unwrapped');
  if (recent.trim()) return recent;
  return read('visible');
}

/** `pane.get`: one pane's stamps and agent state. */
export async function getPane(paneId: string): Promise<{ tokens?: Record<string, string>; agent_status?: string }> {
  return (await request<{ pane: { tokens?: Record<string, string>; agent_status?: string } }>('pane.get', { pane_id: paneId })).pane;
}

/** One process in a pane's foreground process group (`pane.process_info`). */
export interface PaneProcess {
  pid: number;
  /** The process name as the OS reports it (`zsh`, `ssh`; Claude Code reports its version). */
  name: string;
  argv0?: string | null;
  argv?: string[] | null;
  cmdline?: string | null;
}

/** `pane.process_info`: the pane's shell and what runs in its terminal's foreground right now. */
export interface PaneProcessInfo {
  pane_id: string;
  /** The shell herdr started in the pane; null once it has exited. */
  shell_pid?: number | null;
  foreground_process_group_id?: number | null;
  foreground_processes?: PaneProcess[];
}

/**
 * What a pane is running: when the foreground process group is the shell itself (`foreground_process_group_id ===
 * shell_pid`), the pane sits at its prompt. `cloud/reattach.ts` reads it to tell a mirror pane whose `instabox ssh`
 * dropped from one that is attached or that the user is running something in.
 */
export async function paneProcessInfo(paneId: string): Promise<PaneProcessInfo> {
  return (await request<{ process_info: PaneProcessInfo }>('pane.process_info', { pane_id: paneId })).process_info;
}

/** Whether herdr still counts this agent as launching (`agent.start`, until it is first ready or the start times out). */
export async function launchPending(paneId: string): Promise<boolean> {
  const res = await request<{ agent: { launch_pending?: boolean } }>('agent.get', { target: paneId }).catch(() => null);
  return res?.agent.launch_pending === true;
}

/**
 * Local panes only, and only through herdr's own checks (the agent is in the foreground and not blocked). Send a Message
 * with `promptPane` (cloud/prompt.ts), which also handles cloud mirror panes.
 */
export async function promptAgent(paneId: string, text: string): Promise<void> {
  await request('agent.prompt', { target: paneId, text });
}

/**
 * Key presses into a pane. Uses `pane.send_keys`, not `agent.send_keys`: herdr's agent-level call refuses a blocked
 * agent (`agent_blocked`), and answering a blocked agent's prompt (approval menus, folder trust) is what this is for.
 */
export async function sendKeys(paneId: string, keys: string[]): Promise<void> {
  await request('pane.send_keys', { pane_id: paneId, keys });
}

/**
 * `pane.clear`: wipe a pane's screen and scrollback; the shell in it keeps running and redraws its prompt. It also
 * drops what a remote left drawn on the screen, such as a dropped tmux's pinned status row (checked against herdr on
 * 2026-12-15). The cloud mirror's Reset tab (`cloud/reattach.ts`).
 */
export async function clearPane(paneId: string): Promise<void> {
  await request('pane.clear', { pane_id: paneId });
}

export async function focusAgent(paneId: string): Promise<void> {
  await request('agent.focus', { target: paneId });
}

/**
 * The environment every pane Shephrd creates starts with: `SHEPHRD_PORT`, this server's own port. The agents in it
 * reach Shephrd through the plugins (`shephrd-mcp.mjs`, the Claude Code hooks, the composio URL in `.mcp.json`), which
 * read `SHEPHRD_PORT` and fall back to 4848. herdr starts a pane with its own server's environment, which has no
 * `SHEPHRD_PORT`, so without this a Session spawned by a server on another port (a dev server beside the installed
 * one) called :4848 and every tool answered 403 "not a known agent". herdr merges `env` into the pane's environment.
 */
export function paneEnv(): Record<string, string> {
  return { SHEPHRD_PORT: String(config.port) };
}

/** `workspace.create`: a new herdr workspace rooted at `cwd` (one tab, one shell pane), not focused. */
export async function createWorkspace(cwd: string, label: string | null): Promise<{ workspaceId: string }> {
  const res = await request<{ workspace: { workspace_id: string } }>('workspace.create', { cwd, label, focus: false, env: paneEnv() });
  return { workspaceId: res.workspace.workspace_id };
}

/** `tab.create`: a new tab in a workspace, holding one shell pane (its root pane). */
export async function createTab(workspaceId: string, cwd: string | null, label: string | null): Promise<{ tabId: string; paneId: string }> {
  const res = await request<{ tab: { tab_id: string }; root_pane: { pane_id: string } }>('tab.create', { workspace_id: workspaceId, cwd, label, focus: false, env: paneEnv() });
  return { tabId: res.tab.tab_id, paneId: res.root_pane.pane_id };
}

/** `tab.close`: closes the tab and every pane in it, agents included. */
export async function closeTab(tabId: string): Promise<void> {
  await request('tab.close', { tab_id: tabId });
}

/** `pane.split`: a new shell pane beside `targetPaneId`, in `cwd`, with `paneEnv()`. */
export async function splitPane(targetPaneId: string, cwd: string | null, direction: 'right' | 'down' = 'right'): Promise<string> {
  const out = await request<{ pane: { pane_id: string } }>('pane.split', { target_pane_id: targetPaneId, direction, cwd, focus: false, env: paneEnv() });
  if (!out.pane?.pane_id) throw new HerdrError('error', 'herdr did not return the new pane');
  return out.pane.pane_id;
}

/** `pane.close`: closes one pane and ends the agent in it (a Worker, when its tab closes). */
export async function closePane(paneId: string): Promise<void> {
  await request('pane.close', { pane_id: paneId });
}

/**
 * `agent.start` in a pane sitting at its shell prompt, then poll `agent.get` until herdr has detected that agent and
 * reports it ready for input or already working on its launch prompt. Over the socket `agent.start` returns as soon
 * as it launches the agent (the CLI does the waiting itself), and a prompt sent before the agent is detected fails
 * with `agent_not_ready`. `agent.wait` alone doesn't do: the bare shell already counts as idle.
 */
export async function startAgent(paneId: string, kind: string, name: string, timeoutMs = 60_000, args: string[] = []): Promise<void> {
  // Record the harness first, so the apps show its mark (and reports name it) during the seconds before herdr detects
  // the agent, and after a restart in the same pane (`harnessOf` in model.ts). Best effort: a launch never fails on it.
  await stampPane(paneId, { [HARNESS_TOKEN]: kind }).catch(() => {});
  try {
    await request('agent.start', { pane_id: paneId, kind, name, timeout_ms: timeoutMs, ...(args.length ? { args } : {}) }, timeoutMs + 5_000);
  } catch (err) {
    // No answer is not a refusal: herdr may have started the launch all the same, and its timers then need reading too.
    if (NO_ANSWER.has((err as HerdrError).code)) settleLaunch(paneId, timeoutMs);
    throw err;
  }
  // However the poll below ends (a Session is `working` within a second), herdr's launch timers still need reading.
  settleLaunch(paneId, timeoutMs);
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const res = await request<{ agent: { agent?: string | null; interactive_ready?: boolean; agent_status?: string } }>('agent.get', { target: paneId }).catch(() => null);
    if (res?.agent.agent === kind && res.agent.interactive_ready) return;
    // A prompt passed on argv can start the first turn before the first poll. Working agents need not be ready for
    // more input: waiting for that made healthy Codex/Devin launches time out and spawnSession delete their tabs.
    if (res?.agent.agent === kind && res.agent.agent_status === 'working') return;
    // Started but waiting on you (Claude Code's folder-trust prompt, a login): it's up. The first Message waits for it
    // (deliverWhenReady) and the app shows the prompt as a card, so don't hold the request for the full timeout.
    if (res?.agent.agent === kind && res.agent.agent_status === 'blocked') return;
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new HerdrError('timeout', `${kind} didn't become ready in ${Math.round(timeoutMs / 1000)} s`);
}

/** herdr's `AGENT_START_SETTLE_DELAY`: how long after `agent.start` it first lets a launch count as ready. */
export const LAUNCH_SETTLE_MS = 3_000;
/** How far past each of herdr's launch timers the `agent.get` is sent, so it lands after the timer and not on it. */
const LAUNCH_POKE_SLACK_MS = 250;

/** `request()`'s own failures: herdr gave no answer, as opposed to answering with an error. */
const NO_ANSWER = new Set(['timeout', 'socket', 'closed']);

/** The pending `agent.get`s per pane (`settleLaunch`), so a second `agent.start` on a pane replaces the first's. */
const launchWatches = new Map<string, { cancel: () => void }>();

/**
 * When to send `agent.get` after an `agent.start` with this timeout, in ms from the start: just past herdr's settle
 * delay, just past the launch timeout, and once more 2 s later in case the second landed early.
 */
export function launchPokeTimes(timeoutMs: number, settleMs = LAUNCH_SETTLE_MS): number[] {
  const first = settleMs + LAUNCH_POKE_SLACK_MS;
  const times = [first, timeoutMs + LAUNCH_POKE_SLACK_MS, timeoutMs + LAUNCH_POKE_SLACK_MS + 2_000];
  return [...new Set(times.filter((t) => t >= first))].sort((a, b) => a - b);
}

/**
 * Keeps herdr from spinning a core after `agent.start` (herdr 0.9.5, measured 2026-12-02: `herdr server` at ~100% CPU
 * for a Session's whole first turn; one `agent.get` on the pane took it under 2%).
 *
 * herdr keeps two timers per launch (ready after 3 s, give up after `timeout_ms`) and wakes its main loop for the
 * earlier one, but nothing on that wake-up reads them: only an `agent.get` on the pane or a change in the agent's state
 * does. Until then the timer stays in the past and the loop never sleeps. `startAgent` stops asking as soon as the
 * agent is working on its launch prompt, which every Session is within a second, and its state doesn't change again
 * until that first turn ends. So this asks once just after each timer, in the background, and stops when herdr says
 * the launch is over (`launch_pending` false) or the pane is gone (herdr answers with an error). A read herdr didn't
 * answer counts as still pending. At most three requests per launch.
 *
 * Returns a handle for tests; `done` resolves when it stops.
 */
export function settleLaunch(
  paneId: string,
  timeoutMs: number,
  opts: { pending?: (paneId: string) => Promise<boolean>; settleMs?: number } = {},
): { cancel: () => void; done: Promise<void> } {
  const pending =
    opts.pending ??
    (async (id: string) =>
      (await request<{ agent: { launch_pending?: boolean } }>('agent.get', { target: id })).agent.launch_pending === true);
  launchWatches.get(paneId)?.cancel();
  const startedAt = Date.now();
  let timer: NodeJS.Timeout | null = null;
  let finish: () => void = () => {};
  const done = new Promise<void>((resolve) => (finish = resolve));
  const stop = () => {
    if (timer) clearTimeout(timer);
    timer = null;
    if (launchWatches.get(paneId) === watch) launchWatches.delete(paneId);
    finish();
  };
  const watch = { cancel: stop };
  launchWatches.set(paneId, watch);
  const times = launchPokeTimes(timeoutMs, opts.settleMs);
  const next = (i: number) => {
    if (i >= times.length) return stop();
    timer = setTimeout(async () => {
      timer = null;
      // herdr answering with an error means the pane is gone: no launch left to settle. A herdr that didn't answer
      // (busy, restarting) may still hold the launch, so the next read is still owed.
      const still = await pending(paneId).catch((err) => NO_ANSWER.has((err as HerdrError).code));
      if (launchWatches.get(paneId) !== watch) return;
      if (still) next(i + 1);
      else stop();
    }, Math.max(0, startedAt + times[i]! - Date.now()));
    // Never the reason the process stays up.
    timer.unref();
  };
  next(0);
  return { cancel: stop, done };
}

/** Topology events that can change what the snapshot looks like. */
const TOPOLOGY_EVENTS = [
  'workspace.created',
  'workspace.updated',
  'workspace.renamed',
  'workspace.closed',
  'worktree.created',
  'worktree.opened',
  'worktree.removed',
  'tab.created',
  'tab.closed',
  'tab.renamed',
  'tab.moved',
  'pane.created',
  'pane.closed',
  'pane.updated',
  'pane.moved',
  'pane.exited',
  'pane.agent_detected',
];

/**
 * Long-lived subscription to herdr topology events with automatic reconnect.
 * Emits `change` for every event, `connected` / `disconnected` on link changes.
 */
export class HerdrWatcher extends EventEmitter {
  private sock: net.Socket | null = null;
  private stopped = false;
  private retryMs = 1000;
  private retryTimer: NodeJS.Timeout | null = null;

  start() {
    this.connect();
  }

  /** Reconnect now instead of after the backoff (herdr was just started). No-op while connected or connecting. */
  kick() {
    if (this.stopped || this.sock) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.retryMs = 1000;
    this.connect();
  }

  stop() {
    this.stopped = true;
    this.sock?.destroy();
  }

  private connect() {
    if (this.stopped) return;
    const sock = net.createConnection(config.herdrSocket);
    this.sock = sock;
    let buf = '';
    sock.on('connect', () => {
      sock.write(
        JSON.stringify({
          id: 'shephrd:subscribe',
          method: 'events.subscribe',
          params: { subscriptions: TOPOLOGY_EVENTS.map((type) => ({ type })) },
        }) + '\n',
      );
    });
    // Decode as a stream: a multi-byte character split across two chunks must not become U+FFFD (it garbled "—").
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      buf += chunk;
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        if (!line.trim()) continue;
        let msg: { id?: string; result?: { type?: string }; error?: unknown; event?: string; data?: unknown };
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.id === 'shephrd:subscribe') {
          if (msg.result?.type === 'subscription_started') {
            this.retryMs = 1000;
            this.emit('connected');
          }
          continue;
        }
        if (msg.event) this.emit('change', msg.event, msg.data);
      }
    });
    const retry = () => {
      if (this.sock !== sock) return;
      this.sock = null;
      this.emit('disconnected');
      if (this.stopped) return;
      this.retryTimer = setTimeout(() => {
        this.retryTimer = null;
        this.connect();
      }, this.retryMs);
      this.retryMs = Math.min(this.retryMs * 2, 15_000);
    };
    sock.on('error', retry);
    sock.on('close', retry);
  }
}

/**
 * `pane.report_metadata`: writes string tokens onto a pane (Parent stamps, `shephrd_level`). They show up as
 * `tokens` on the pane and its agent in the snapshot. herdr caps a pane at 16 tokens.
 */
export async function stampPane(paneId: string, tokens: Record<string, string>): Promise<void> {
  await request('pane.report_metadata', { pane_id: paneId, source: 'shephrd', tokens });
}

/**
 * `pane.report_agent`: tell herdr what agent a pane is running and its state, from outside the pane. A cloud Session's
 * pane runs `instabox ssh … tmux attach`, so herdr can't see Claude Code in it; the cloud bridge reports it instead
 * (`source: 'shephrd-cloud'`), and status, Needs-you and close use today's code paths.
 */
export async function reportAgent(paneId: string, agent: string, state: 'idle' | 'working' | 'blocked' | 'unknown', message: string | null = null): Promise<void> {
  await request('pane.report_agent', { pane_id: paneId, source: 'shephrd-cloud', agent, state, message });
}

/** `pane.send_text`: literal text into a pane, no Enter. Works while the agent is blocked (free-text answers). */
export async function sendText(paneId: string, text: string): Promise<void> {
  await request('pane.send_text', { pane_id: paneId, text });
}

/**
 * Send an agent its first Message once it can take one. A fresh agent may first block on a prompt only you can answer
 * (Claude Code asks whether to trust a new folder); a prompt sent then is refused (`agent_blocked`) and lost. This waits,
 * in the background, until the agent is idle, then sends it. Gives up after `timeoutMs` (default 30 min) and logs why.
 * herdr can report a fresh Codex `idle`/`done` while a startup menu (folder trust, hook review) is on screen, so it
 * also waits while the screen's last lines show one (`startupMenuShown`): typed into a menu, the brief would be lost.
 */
export function deliverWhenReady(paneId: string, text: string, timeoutMs = 30 * 60_000): void {
  const deadline = Date.now() + timeoutMs;
  // The screen at the last tick that looked ready: it must look ready, unchanged, twice in a row. A fresh agent can
  // report idle a moment before it draws a startup menu (Codex's hook review), and Enter would pick that menu's option.
  let settled: string | null = null;
  const tick = async () => {
    const res = await request<{ agent: { agent_status?: string; interactive_ready?: boolean } }>('agent.get', { target: paneId }).catch(() => null);
    if (!res) return console.error(`[deliver] ${paneId} is gone; its first message was not sent`);
    const st = res.agent.agent_status;
    const idle = (st === 'idle' || st === 'done') && res.agent.interactive_ready !== false;
    const screen = idle ? await readPane(paneId, 60).catch(() => '') : '';
    const ready = idle && !startupMenuShown(screen) && settled === screen;
    settled = idle && !startupMenuShown(screen) ? screen : null;
    if (ready) {
      try {
        await promptAgent(paneId, text);
        return;
      } catch (err) {
        if ((err as HerdrError).code !== 'agent_blocked' && (err as HerdrError).code !== 'agent_not_ready') {
          return console.error(`[deliver] ${paneId}: ${(err as Error).message}`);
        }
      }
    }
    if (Date.now() > deadline) return console.error(`[deliver] ${paneId} never became ready; its first message was not sent`);
    setTimeout(() => void tick(), 1500);
  };
  void tick();
}

/**
 * Whether a pane's screen ends in a numbered choice menu with a cursor on one option (Codex `› 1. Trust and continue`,
 * Claude Code `❯ 1. Yes, I trust this folder`, Devin `❭ 1 Yes, trust`) or a menu footer (`enter confirm · esc skip`,
 * `↑↓ select · ↵ confirm · esc cancel`): an agent waiting on a startup prompt.
 */
export function startupMenuShown(screen: string): boolean {
  // Codex draws inline at the top of the pane, so the screen ends in blank rows: look above them.
  const tail = screen.replace(/\s+$/, '').split('\n').slice(-20).join('\n');
  return /^\s*(❯|›|❭|>)\s*\d+[.)]?\s+\S/m.test(tail) || /(enter|↵) (to )?(confirm|continue|select)\b.*\besc\b/i.test(tail);
}

export interface CreatedWorktree {
  workspaceId: string;
  /** The worktree's checkout path. */
  path: string;
  branch: string | null;
  /** The new workspace's first pane (its shell), where the session's agent starts. */
  paneId: string;
  tabId: string;
}

/**
 * `worktree.create`: a git worktree on a new branch, opened as its own herdr workspace. `trust_repository` pre-trusts
 * it for the agent harness, so Claude Code starts without the folder-trust prompt.
 *
 * `worktree.create` takes no `env`, so the shell pane it opens has no `SHEPHRD_PORT` (`paneEnv`). It is swapped for a
 * split that has one, in the same tab, and closed; the pane returned is the split, where the agent starts.
 */
export async function createWorktree(opts: { workspaceId: string; branch: string; base: string; label: string }): Promise<CreatedWorktree> {
  const res = await request<{ workspace: { workspace_id: string }; worktree: { checkout_path: string; branch?: string | null } }>(
    'worktree.create',
    { workspace_id: opts.workspaceId, branch: opts.branch, base: opts.base, label: opts.label, trust_repository: true, focus: false },
    60_000,
  );
  const workspaceId = res.workspace.workspace_id;
  // The new workspace opens with one tab holding one shell pane.
  for (let i = 0; i < 20; i++) {
    const snap = await getSnapshot();
    const pane = snap.panes.find((p) => p.workspace_id === workspaceId);
    if (pane) {
      const paneId = await splitPane(pane.pane_id, res.worktree.checkout_path);
      await closePane(pane.pane_id);
      return { workspaceId, path: res.worktree.checkout_path, branch: res.worktree.branch ?? opts.branch, paneId, tabId: pane.tab_id };
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new HerdrError('timeout', `worktree workspace ${workspaceId} has no pane`);
}

/** `worktree.remove`: removes the checkout and closes its workspace. Without `force` git refuses a dirty worktree. */
export async function removeWorktree(workspaceId: string, force = false): Promise<void> {
  await request('worktree.remove', { workspace_id: workspaceId, force }, 60_000);
}

/** `workspace.close`: closes a herdr workspace and every pane in it (the worktree checkout stays on disk). */
export async function closeWorkspace(workspaceId: string): Promise<void> {
  await request('workspace.close', { workspace_id: workspaceId });
}

/** `tab.rename`. */
export async function renameTab(tabId: string, label: string): Promise<void> {
  await request('tab.rename', { tab_id: tabId, label });
}
