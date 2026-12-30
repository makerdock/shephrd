/**
 * Cloud Sessions in Shephrd: the herdr side of `lifecycle.ts` and `bridge.ts`.
 *
 * spawn: box (caps → create from snapshot → prework: branch, brief, Claude Code in tmux) → a normal Session tab in the
 *        Workspace, stamped like a local one plus `shephrd_runner=cloud` / `shephrd_box`, whose pane runs
 *        `instabox ssh <box> -- tmux new-session -A -s agent` → herdr told the pane runs Claude, `working` → bridge.
 * close: `lifecycle.close` (refuses unpushed work unless discarding), then the tab; `sessions.ts closeSession` calls it.
 * worker: `spawn_worker` from a cloud Project (`hierarchy/workers.ts`): a **sibling** box under the same caps, made by the
 *        core (a box never holds Instabox credentials and never makes a box), and its own ☁︎ mirror tab stamped
 *        `fleet_parent=<the Project's mirror pane>` / `fleet_role=task`, so the hierarchy shows it as that Project's
 *        Worker exactly like a local one. Tracked by the bridge; its calls run as the Worker's pane (level `worker`).
 * boot:  re-track every stamped cloud pane (Sessions and Workers), start the bridge, read spend, and reap orphaned boxes
 *        every 30 min.
 * drop:  a mirror pane whose `instabox ssh` ended (the Mac slept, the network reset) is reattached by `reattach.ts`
 *        (`mirrorWatch`): same fixed attach line, only into the bare shell the drop left, only for a running box.
 *        What it finds shows as `SessionInfo.cloud.link` (`fleet.cloudLink`); `reconnectMirror` is the Reconnect action.
 *
 * Nothing listens for the box: delivery is a loopback request from this server to its own routes (with `X-Shephrd`
 * and the mirror pane as `X-Shephrd-Pane`), so `guard.ts` and `scope.ts` apply exactly as for a local Session.
 */
import { appleWork } from './worker-runner.ts';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import type { AgentStatus, CloudChatState, CloudLink, Orchestrator, RunnerChosenBy, RunnerCode, SessionOutcome, WorkKind, Workspace } from '@shephrd/shared';
import { config } from '../config.ts';
import { RESET_TERMINAL_MODES, clearPane, closeTab, createTab, getSnapshot, paneProcessInfo, readPane, reportAgent, resetPaneModes, sendKeys, sendText, stampPane } from '../herdr/client.ts';
import { BOX_TOKEN, BRANCH_TOKEN, KIND_TOKEN, OUTCOME_TOKEN, PARENT_TOKEN, REQUEST_TOKEN, RUNNER_BY_TOKEN, RUNNER_CODE_TOKEN, RUNNER_REASON_TOKEN, RUNNER_TOKEN, SHORT_NAME_TOKEN, TODO_TOKEN } from '../herdr/model.ts';
import type { HerdrSnapshot } from '../herdr/types.ts';
import { agentGone, markAgentGone, probeAgent } from './agent-live.ts';
import { CloudBridge, type PaneAgentState } from './bridge.ts';
import { type Loopback, httpLoopback } from './calls.ts';
import { InstaboxProvider } from './instabox.ts';
import { instanceId } from './instance-id.ts';
import { type CloseBoxOutcome, CloudBoxes, CloudError } from './lifecycle.ts';
import { processCpuSeconds, signalProcess } from './cpu.ts';
import { ATTACH_COMMAND, DEPS_NOTE } from './prework.ts';
import { SpawnTimer } from '../workspace-agent/spawn-timing.ts';
import type { BoxProvider } from './provider.ts';
import { LastScreens } from './last-screen.ts';
import { type BoxChat, BoxTranscripts, chatState } from './transcript.ts';
import { type MirrorEscalation, type MirrorPane, MirrorReattach, ReattachError } from './reattach.ts';
import { originRepo } from './repo.ts';
import { redact } from './secrets.ts';
import { WorkerBoxRegistry, WorkerBoxes, isWorkerBox } from './worker-boxes.ts';
import { readInstaboxPrefs } from './prefs.ts';

/** What a cloud Session's first message ends with (the local `REPORTING_FOOTER`, for a box). */
export const CLOUD_FOOTER = [
  '',
  '---',
  'You are a cloud Session started by the Workspace agent in Shephrd, in your own sandbox box on your own branch (already checked out). Work only on this branch; never push to main.',
  'Deliver through GitHub: commit, `git push -u origin HEAD`, and open the PR with `gh pr create`. Nothing on this box is copied back, so unpushed work is lost when the Session closes. The box is deleted 24 hours after it started whatever its state, so push your branch at every milestone and always before you stop to wait for the user.',
  'Report back with the shephrd MCP tool `report_to_workspace` when you start, when you are blocked on a decision, when you open a PR, and when you are done. Every shephrd tool works from a box: each call is queued and answered by Shephrd, and the request/response ones (hierarchy, recall, list_open_cards and the rest) may take a few seconds. If one returns `pending: true`, Shephrd has not answered yet; carry on and do not repeat it. `request_secret` writes the value into `~/.config/shephrd/env` in this box. To hand a slice of the work to a Worker, use `spawn_worker`: Shephrd starts it in its own sibling box on its own branch, under you in the hierarchy.',
  'Tool names are case-sensitive: shell work is `Bash` (capital B; there is no lowercase `bash`), and the shephrd tools are the MCP tools `mcp__plugin_shephrd_shephrd__*` (`report_to_workspace`, `todo_*`, `recall`, `ask_decision`, `publish_artifact` and the rest).',
  'For Railway, Vercel and GitHub Actions, use the `host_cli` tool instead of asking for keys: it runs on the Shephrd server, which is logged in (read-only commands run at once; a change raises an approval card for the user). Do not use `request_secret` for these.',
  DEPS_NOTE,
  'If `npm run lint` shows a missing tsc or 0-byte package files, check `df /tmp` first: this box sets TMPDIR=/data/tmp, so rerun `npm ci` in a shell that has it.',
  'When the work is delivered, end with a short summary of what changed and where (branch, PR).',
].join('\n');

/** What a cloud Worker's brief ends with: where it sits, and that it delivers through GitHub like its Project. */
export const cloudWorkerFooter = (parent: string, base: string) =>
  [
    '',
    '',
    '---',
    `You are a Worker in Shephrd, spawned by the Project agent "${parent}" into your own cloud box on your own branch (already checked out, cut from \`${base}\`). Work only on this branch; never push to main.`,
    `Deliver through GitHub: commit, \`git push -u origin HEAD\`, and open the PR with \`gh pr create --base ${base}\`. Nothing on this box is copied back, so unpushed work is lost when the box goes.`,
    'Report progress with the shephrd MCP tool `report_to_workspace` (it is posted on your Project) when you start, when you are blocked, and when your PR is open. Your Project agent can read your pane. Each call is queued and answered by Shephrd; if one returns `pending: true`, carry on and do not repeat it. You cannot spawn Workers yourself.',
    'For Railway, Vercel and GitHub Actions, use the `host_cli` tool instead of asking for keys: it runs on the Shephrd server, which is logged in (read-only commands run at once; a change raises an approval card for the user). Do not use `request_secret` for these.',
    DEPS_NOTE,
    'If `npm run lint` shows a missing tsc or 0-byte package files, check `df /tmp` first: this box sets TMPDIR=/data/tmp, so rerun `npm ci` in a shell that has it.',
    'When the work is delivered, end with a short summary of what changed and where (branch, PR).',
  ].join('\n');

/** POSIX single-quote an argv for the pane's shell. */
export const shellLine = (argv: string[]) => argv.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replace(/'/g, `'\\''`)}'`)).join(' ');

let instance: { boxes: CloudBoxes; bridge: CloudBridge; registry: WorkerBoxRegistry } | null = null;
let released: WorkerBoxes | null = null;

const offsetsFile = () => path.join(config.dataDir, 'cloud', 'offsets.json');
function loadOffsets(): Record<string, number> {
  try {
    return JSON.parse(readFileSync(offsetsFile(), 'utf8')) as Record<string, number>;
  } catch {
    return {};
  }
}

/** The loopback delivery: this server's own route, as the mirror pane. */
/**
 * One request to this server's own API as the mirror pane, GET or POST, with the status and JSON body back (a non-2xx
 * is an answer, not an exception). `route` comes from `calls.ts` / `OUTBOX_ROUTES`, never from a box.
 */
export const loopback: Loopback = httpLoopback(() => config.port);

/** A box was deleted or found gone: forget its last screen folder (`<dataDir>/cloud/<box>/`), its cached transcript and its bridge entry. */
function dropBoxRecord(boxId: string) {
  lastScreens.forget(boxId);
  boxTranscripts?.forget(boxId);
  instance?.bridge.untrack(boxId);
}

/** The process-wide cloud runner (Instabox), made on first use. Tests build their own `CloudBoxes` / `CloudBridge`. */
export function cloud(provider: BoxProvider = new InstaboxProvider()) {
  if (instance) return instance;
  const offsets = loadOffsets();
  const bridge = new CloudBridge(provider, {
    loopback,
    reportState: (pane, state) => reportAgent(pane, 'claude', state),
    transcriptPath: (box, file) => transcripts(provider).notePath(box, file),
    offsets: {
      load: (b) => offsets[b] ?? 0,
      save: (b, o) => {
        offsets[b] = o;
        try {
          mkdirSync(path.dirname(offsetsFile()), { recursive: true });
          // Whole or not at all: a torn file would load as no offsets, and old calls would run again.
          writeFileSync(`${offsetsFile()}.tmp`, JSON.stringify(offsets));
          renameSync(`${offsetsFile()}.tmp`, offsetsFile());
        } catch (err) {
          console.error('[cloud] saving outbox offsets:', (err as Error).message);
        }
      },
    },
  });
  const registry = new WorkerBoxRegistry(path.join(config.dataDir, 'cloud', 'worker-boxes.json'));
  instance = { boxes: new CloudBoxes(provider, { instanceId: instanceId(config.dataDir), recorded: () => recordedBoxes(registry, offsets), onRemoved: dropBoxRecord }), bridge, registry };
  return instance;
}

/**
 * Boxes this instance's own state records, so a box made before the instance label existed is still cleaned up by the
 * instance that made it (and never by another one, whose data dir and herdr don't list it): the Workers' registry, the
 * bridge's offsets file, and the boxes its live Sessions and Workers are attached to.
 */
export function recordedBoxes(registry: WorkerBoxRegistry, offsets: Record<string, number>, live: string[] = liveBoxes?.() ?? []): Set<string> {
  return new Set([...registry.all().map((e) => e.boxId), ...Object.keys(offsets), ...live]);
}
let liveBoxes: (() => string[]) | null = null;

export interface CloudSpawnInput {
  ws: Workspace;
  title: string;
  /** Its short name (`shephrd_short_name`). */
  shortName?: string;
  kind: WorkKind;
  /** What it ends in; stamped `shephrd_outcome`. Default `pr`. */
  outcome?: SessionOutcome;
  branch: string;
  base: string;
  repo: string;
  requestId: string;
  /** The first message, or a promise of it: the box is made and prepared while it is being written (`CloudBoxes.start`). */
  brief: string | Promise<string>;
  /** Collects the stage times of the start for the `[spawn]` log line. */
  timer?: SpawnTimer;
  /**
   * The task itself is Swift/Xcode work (judged from the title and the user's own request, never the composed `brief`, which
   * carries memory and repo notes that mention Swift and `mac/` on any task). Unset: judged from the title alone. With no NoMac
   * key a true value refuses the start; a false one starts the box without it.
   */
  needsMac?: boolean;
  /** The words that made it Swift/Xcode work, quoted in a refusal (`AppleVerdict.evidence`). */
  macEvidence?: string | null;
  /** The user's own request text (not the composed `brief`), kept for a later `nomac_key` ask. */
  macText?: string;
  /** Why it runs in a box and who chose it (`shephrd_runner_reason` / `shephrd_runner_by`). */
  runnerReason?: string;
  runnerCode?: RunnerCode;
  runnerBy?: RunnerChosenBy;
}

export interface CloudSpawned {
  tabId: string;
  paneId: string;
  box: string;
  warning: string | null;
}

/** The herdr calls a mirror tab needs. `session.ts` uses the real client; tests pass a recorder. */
export interface MirrorHerdr {
  createTab(workspaceId: string, cwd: string | null, label: string): Promise<{ tabId: string; paneId: string }>;
  stampPane(paneId: string, tokens: Record<string, string>): Promise<void>;
  closeTab(tabId: string): Promise<void>;
  waitForShell(paneId: string): Promise<void>;
  sendText(paneId: string, text: string): Promise<void>;
  sendKeys(paneId: string, keys: string[]): Promise<void>;
  /** The pane's last lines; optional so a test's recorder needn't have a screen. */
  readScreen?(paneId: string): Promise<string>;
  reportWorking(paneId: string): Promise<void>;
}

const realHerdr: MirrorHerdr = {
  createTab,
  stampPane,
  closeTab,
  waitForShell: (p) => waitForShell(p),
  sendText,
  sendKeys,
  readScreen: (p) => readPane(p, 40),
  reportWorking: (p) => reportAgent(p, 'claude', 'working'),
};

/** The cloud runner a spawn uses: the process-wide one, or a test's own. */
export interface CloudRuntime {
  boxes: CloudBoxes;
  bridge: CloudBridge;
  /** Which box is which Worker's (`worker-boxes.ts`); a test that doesn't care leaves it out. */
  registry?: WorkerBoxRegistry;
}

/** The process-wide worker box releaser (`worker-boxes.ts`): the registry, the sweep, and the cards for kept boxes. */
export function workerBoxes(): WorkerBoxes {
  if (released) return released;
  const rt = cloud();
  released = new WorkerBoxes({
    registry: rt.registry,
    boxes: rt.boxes,
    untrack: (b) => rt.bridge.untrack(b),
    livePanes: () => {
      const snap = liveSnapshot?.() ?? null;
      return snap ? new Set(mirrorPanes(snap).map((m) => m.boxId)) : null;
    },
  });
  return released;
}
let liveSnapshot: (() => Pick<HerdrSnapshot, 'panes'> | null | undefined) | null = null;

/** Cards for Worker boxes kept because they hold unpushed work; empty before any box exists. */
export const workerBoxCards = () => released?.cards() ?? [];

/**
 * A started box's ☁︎ mirror tab in the Workspace: stamped with `tokens` (plus `shephrd_runner=cloud` / `shephrd_box`),
 * attached to the box's tmux session, reported `working`, and tracked by the bridge. On any failure the tab and the box
 * both go, and the error is a `CloudError` saying `what` failed.
 */
async function openMirror(rt: CloudRuntime, herdr: MirrorHerdr, box: string, ws: Workspace, title: string, tokens: Record<string, string>, what: string): Promise<{ tabId: string; paneId: string }> {
  let tab: { tabId: string; paneId: string } | null = null;
  try {
    // The pane's cwd is the Workspace root only so herdr has somewhere to start the shell; nothing runs there.
    tab = await herdr.createTab(ws.id, ws.root, `☁︎ ${title}`.slice(0, 48));
    await herdr.stampPane(tab.paneId, { ...tokens, [RUNNER_TOKEN]: 'cloud', [BOX_TOKEN]: box });
    await herdr.waitForShell(tab.paneId);
    const line = attachLine(rt.boxes.provider, box);
    await herdr.sendText(tab.paneId, line);
    await herdr.sendKeys(tab.paneId, ['enter']);
    await herdr.reportWorking(tab.paneId);
  } catch (err) {
    if (tab) await herdr.closeTab(tab.tabId).catch(() => {});
    await rt.boxes.removeBox(box).catch((e) => console.error(`[cloud] couldn't delete ${box}:`, redact((e as Error).message)));
    throw err instanceof CloudError ? err : new CloudError(502, `Starting ${what}'s tab failed: ${(err as Error).message}`);
  }
  rt.bridge.track(box, tab.paneId, 'working');
  rt.bridge.start();
  return tab;
}

/** `needsMac` and its evidence for a box: the caller's verdict, else the title alone (a composed brief mentions Swift on any task). */
function macFields(needsMac: boolean | undefined, evidence: string | null | undefined, title: string, outcome?: SessionOutcome) {
  if (needsMac !== undefined) return { needsMac, macEvidence: evidence ?? null };
  const v = appleWork(title, '', outcome);
  return { needsMac: v.apple, macEvidence: v.evidence };
}

/** Start a cloud Session's box and its mirror tab. On any failure nothing is left behind (box deleted, tab closed). */
export async function spawnCloud(input: CloudSpawnInput, rt: CloudRuntime = cloud(), herdr: MirrorHerdr = realHerdr): Promise<CloudSpawned> {
  const timer = input.timer ?? new SpawnTimer();
  // One key per Session, not per request: several Sessions can share a request, and the box name and label come from this.
  const { box, warning } = await rt.boxes.start({
    sessionId: `${input.requestId}-${randomBytes(3).toString('hex')}`,
    requestId: input.requestId,
    workspaceId: input.ws.id,
    repo: input.repo,
    branch: input.branch,
    base: input.base,
    brief: input.brief,
    timer,
    title: input.title,
    macText: input.macText,
    ...macFields(input.needsMac, input.macEvidence, input.title, input.outcome),
    // ~/.shephrd/context.json in the box: the SessionStart hook's level line (prework.ts contextJson).
    context: { level: 'project', workspace: input.ws.name, parent: input.ws.id, skill: 'shephrd-project' },
  });
  const tab = await timer.stage('mirror', () => openMirror(
    rt,
    herdr,
    box.id,
    input.ws,
    input.title,
    {
      [PARENT_TOKEN]: input.ws.id,
      [REQUEST_TOKEN]: input.requestId,
      [KIND_TOKEN]: input.kind,
      [OUTCOME_TOKEN]: input.outcome ?? 'pr',
      [BRANCH_TOKEN]: input.branch,
      ...(input.shortName ? { [SHORT_NAME_TOKEN]: input.shortName } : {}),
      ...(input.runnerReason ? { [RUNNER_REASON_TOKEN]: input.runnerReason.slice(0, 300) } : {}),
      ...(input.runnerBy ? { [RUNNER_BY_TOKEN]: input.runnerBy } : {}),
      ...(input.runnerCode ? { [RUNNER_CODE_TOKEN]: input.runnerCode } : {}),
    },
    'the cloud Session',
  ));
  return { tabId: tab.tabId, paneId: tab.paneId, box: box.id, warning };
}

/**
 * The Worker stamp (`herdr/model.ts` `parentStamp`, docs/adr/0001): the spawner's pane and the role. A stamped agent is
 * never an Orchestrator of its own; it is counted and listed under the tab of its `fleet_parent` pane.
 */
export const FLEET_PARENT_TOKEN = 'fleet_parent';
export const FLEET_ROLE_TOKEN = 'fleet_role';

export interface CloudWorkerInput {
  ws: Workspace;
  /** The Project agent's mirror pane: the caller, as `scope.ts` resolved it. */
  parentPaneId: string;
  /** A short id for the Worker (box name and `shephrd_session` label). */
  workerId: string;
  title: string;
  branch: string;
  base: string;
  repo: string;
  brief: string;
  /** Who chose the box (`shephrd_runner_by`). */
  chosenBy?: RunnerChosenBy;
  /** The plan todo it works on (`shephrd_todo`). */
  todoId?: string;
  /** Judged by the caller from the Project's own brief (`hierarchy/workers.ts`); unset, from the title alone, never this composed brief. */
  needsMac?: boolean;
  macEvidence?: string | null;
  /** The Project's own brief for the task (not the composed footer), kept for a later `nomac_key` ask. */
  macText?: string;
}

/**
 * A Worker on a box (its Project may be local or cloud): a sibling box (same caps: past them this throws a 429 `CloudError` and nothing is made),
 * then its own ☁︎ mirror tab stamped as the Project's Worker, tracked by the bridge.
 */
export async function startCloudWorker(input: CloudWorkerInput, rt: CloudRuntime = cloud(), herdr: MirrorHerdr = realHerdr): Promise<CloudSpawned> {
  const { box, warning } = await rt.boxes.start({
    sessionId: input.workerId,
    workspaceId: input.ws.id,
    repo: input.repo,
    branch: input.branch,
    base: input.base,
    brief: input.brief,
    parentPaneId: input.parentPaneId,
    title: input.title,
    macText: input.macText,
    ...macFields(input.needsMac, input.macEvidence, input.title),
    // #191 adds `context` to the prework input: a Worker's is {level: 'worker', parent: input.parentPaneId, …}.
    context: { level: 'worker', workspace: input.ws.name, parent: input.parentPaneId, skill: 'shephrd-project' },
  });
  const tab = await openMirror(rt, herdr, box.id, input.ws, input.title, { [FLEET_PARENT_TOKEN]: input.parentPaneId, [FLEET_ROLE_TOKEN]: 'task', [BRANCH_TOKEN]: input.branch, ...(input.chosenBy ? { [RUNNER_BY_TOKEN]: input.chosenBy } : {}), ...(input.todoId ? { [TODO_TOKEN]: input.todoId } : {}) }, 'the cloud Worker');
  rt.registry?.add({ paneId: tab.paneId, boxId: box.id, parentPaneId: input.parentPaneId, workspaceId: input.ws.id, repo: input.repo, branch: input.branch, startedAt: Date.now() });
  return { tabId: tab.tabId, paneId: tab.paneId, box: box.id, warning };
}

/**
 * Every cloud Worker pane in a herdr snapshot: stamped `shephrd_runner=cloud` + `shephrd_box` and `fleet_parent`. They
 * are not Orchestrators, so boot finds them here to re-track them and to keep the reaper off their boxes.
 */
export function cloudWorkerPanes(snap: Pick<HerdrSnapshot, 'panes' | 'agents'>): { boxId: string; paneId: string; parentPaneId: string; state: PaneAgentState }[] {
  const status = new Map(snap.agents.map((a) => [a.pane_id, a.agent_status]));
  const out: { boxId: string; paneId: string; parentPaneId: string; state: PaneAgentState }[] = [];
  for (const p of snap.panes) {
    const t = p.tokens ?? {};
    if (t[RUNNER_TOKEN] !== 'cloud' || !t[BOX_TOKEN] || !t[FLEET_PARENT_TOKEN]) continue;
    out.push({ boxId: t[BOX_TOKEN], paneId: p.pane_id, parentPaneId: t[FLEET_PARENT_TOKEN], state: paneState(status.get(p.pane_id) ?? p.agent_status) });
  }
  return out;
}

const paneState = (s: AgentStatus): PaneAgentState => (s === 'working' ? 'working' : s === 'blocked' ? 'blocked' : s === 'unknown' ? 'unknown' : 'idle');

/** herdr opens the tab's shell a moment after `tab.create`; text typed before it is up can be lost. */
async function waitForShell(paneId: string) {
  for (let i = 0; i < 20; i++) {
    const snap = await getSnapshot().catch(() => null);
    if (snap?.panes.some((p) => p.pane_id === paneId)) return;
    await new Promise((r) => setTimeout(r, 250));
  }
}

/** Every mirror pane in a herdr snapshot, Sessions and Workers: stamped `shephrd_runner=cloud` + `shephrd_box`. */
export function mirrorPanes(snap: Pick<HerdrSnapshot, 'panes'> | null): MirrorPane[] {
  const out: MirrorPane[] = [];
  for (const p of snap?.panes ?? []) {
    const t = p.tokens ?? {};
    if (t[RUNNER_TOKEN] === 'cloud' && t[BOX_TOKEN]) out.push({ paneId: p.pane_id, boxId: t[BOX_TOKEN] });
  }
  return out;
}

export { RESET_TERMINAL_MODES };
/**
 * The attach line a mirror pane runs: reset the terminal's modes, the provider's argv for `ATTACH_COMMAND`
 * shell-quoted (through `instabox ssh`, which also renews an expired SSH cert), then the same reset again. Only the box
 * id varies.
 *
 * The reset after ssh is what a drop runs next, so the tab is back at a plain prompt with mouse tracking off before
 * anyone scrolls it. It also keeps `ATTACH_COMMAND` from being the end of the line: mouse reports that land between the
 * echo check and Enter (`65;60;20M…`) are appended to the reset's `printf`, never to `-s agent`. On 2026-12-15 they
 * were, and `tmux new-session -A -s agent65` opened an empty session instead of the agent's.
 */
export const attachLine = (provider: Pick<BoxProvider, 'attachArgv'>, boxId: string) => `${RESET_TERMINAL_MODES}; ${shellLine(['sh', '-c', `trap : INT; "$@"; ${RESET_TERMINAL_MODES}`, 'sh', ...provider.attachArgv(boxId, ATTACH_COMMAND)])}; ${RESET_TERMINAL_MODES}`;

let watch: MirrorReattach | null = null;
/** The last attached screen of every mirror pane, by box (`last-screen.ts`). */
export const lastScreens = new LastScreens();
/** How long a chat read waits for a slow box before serving the messages it already has. */
const SLOW_READ_MS = 1500;
/** What each box's own Claude transcript says, read over exec (`transcript.ts`): the chat of every cloud Session. */
let boxTranscripts: BoxTranscripts | null = null;
const transcripts = (provider: BoxProvider = instance?.boxes.provider ?? new InstaboxProvider()) => (boxTranscripts ??= new BoxTranscripts(provider));

/** What the watcher needs from the fleet: the last herdr snapshot, and a way to republish when a link changes. */
export interface MirrorFleet {
  snapshot?: Pick<HerdrSnapshot, 'panes'> | null;
  refreshNow?(): void;
  cloudLink?: ((paneId: string) => CloudLink | null) | null;
  cloudLastScreen?: ((paneId: string) => { text: string; at: number } | null) | null;
  cloudTranscript?: ((paneId: string, working: boolean) => Promise<BoxChat | null>) | null;
  cloudChat?: ((paneId: string) => CloudChatState | null) | null;
  /** Fleet is an EventEmitter: `cloud-link-escalated` carries a `MirrorEscalation` to the Workspace agent's reports. */
  emit?(event: 'cloud-link-escalated', e: MirrorEscalation): unknown;
}

/**
 * The process-wide mirror watcher (`reattach.ts`), made on first use over the real herdr and the Instabox provider. It
 * reads the fleet's last snapshot for mirror panes, so with none it makes no herdr or Instabox call at all.
 */
export function mirrorWatch(fleet: MirrorFleet, provider: BoxProvider = instance?.boxes.provider ?? new InstaboxProvider()): MirrorReattach {
  if (watch) return watch;
  watch = new MirrorReattach({
    herdr: { processInfo: paneProcessInfo, readScreen: (p) => readPane(p, 80), sendText, sendKeys, clear: clearPane, resetModes: (p) => resetPaneModes(p) },
    provider,
    cpuSeconds: processCpuSeconds,
    signal: signalProcess,
    // No snapshot yet (herdr is down or starting): unknown, not "no mirror panes".
    panes: () => (fleet.snapshot ? mirrorPanes(fleet.snapshot) : null),
    attachLine: (boxId) => attachLine(provider, boxId),
    onChange: () => fleet.refreshNow?.(),
    onEscalate: (e) => void fleet.emit?.('cloud-link-escalated', e),
    onScreen: (boxId, text) => lastScreens.note(boxId, text, Date.now()),
    // herdr can't see the agent inside the ssh session: say again what the bridge last knew, so the tab's status is current.
    onAttached: (paneId) => {
      const state = instance?.bridge.stateOf(paneId);
      if (state) void reportAgent(paneId, 'claude', state).catch(() => {});
    },
  });
  return watch;
}

/** A mirror pane's link when it is not attached to its box (`SessionInfo.cloud.link`); null when attached or unknown. */
export const cloudLinkOf = (paneId: string): CloudLink | null => watch?.link(paneId) ?? null;

/**
 * Before input meant for a cloud Session's agent: if its tab is not attached, put it back first (the same Reconnect as
 * the card's, so only the fixed attach line is ever typed, into a shell proven to be on an empty prompt line). Input
 * itself never goes through the tab's shell. With `waitMs` it also waits for the link to come back. True when the tab
 * is attached (or was never a mirror), false when it could not be (paused or deleted box, Shephrd refused, too slow).
 */
export async function reconnectBeforeInput(paneId: string, waitMs = 0, w: Pick<MirrorReattach, 'link' | 'reconnect'> | null = watch): Promise<boolean> {
  const link = w?.link(paneId);
  if (!w || !link) return true;
  if (link.state === 'detached') {
    try {
      await w.reconnect(paneId);
    } catch {
      return false;
    }
  } else if (link.state !== 'reconnecting') return false;
  for (const end = Date.now() + waitMs; w.link(paneId) && Date.now() < end; ) await new Promise((r) => setTimeout(r, 250));
  return !w.link(paneId);
}

/**
 * The Reconnect action (`POST /agents/:paneId/reconnect`): reattach a dropped mirror pane now. `fresh` is Reset tab
 * (`?fresh=1`): clear the pane's screen first. Throws `ReattachError`, also when nothing could be typed.
 */
export async function reconnectMirror(paneId: string, opts: { fresh?: boolean } = {}): Promise<{ ok: true; already: boolean }> {
  if (!watch) throw new ReattachError(404, 'That is not a cloud Session tab.');
  return watch.reconnect(paneId, opts);
}

/**
 * Close a cloud Session's box before its tab goes (`sessions.ts closeSession`). `check`: only say whether it could be
 * closed now, deleting nothing (the tool answers on that; the box is looked at again before it is deleted).
 */
export async function closeCloud(o: Orchestrator, opts: { discard: boolean; check?: boolean; agentGone?: boolean }): Promise<CloseBoxOutcome> {
  const box = o.session?.cloud?.box;
  if (!box) return { closed: true, deleted: false };
  const repo = (await repoOf(o)) ?? '';
  const { boxes, bridge } = cloud();
  if (!repo && !opts.discard) return { closed: false, reason: "the cloud Session's repo couldn't be worked out, so its unpushed work can't be checked. Close with discard: true to delete the box anyway." };
  if (opts.check) return boxes.closable(box, repo || 'unknown/unknown', opts);
  const out = await boxes.close(box, repo || 'unknown/unknown', opts);
  if (out.closed) {
    bridge.untrack(box);
  }
  return out;
}

/**
 * Whether a cloud Session's agent process is gone, asked of its box now (and remembered, so its status turns `dead`). The
 * same check `send_to_session` makes (`agent-live.ts`). False when the box can't be asked: that is not proof it died.
 */
export async function cloudAgentGone(o: Orchestrator, paneId: string = o.leadPaneId, maxAgeMs = 0): Promise<boolean> {
  const box = o.session?.cloud?.box;
  if (!box) return false;
  if (agentGone(paneId)) return true;
  // A box found alive is not asked again for `maxAgeMs` (the health check asks every Session each pass).
  const seen = aliveAt.get(box);
  if (maxAgeMs > 0 && seen !== undefined && Date.now() - seen < maxAgeMs) return false;
  const life = await (async () => probeAgent(cloud().boxes.provider, box))().catch(() => null);
  if (life?.state === 'alive') aliveAt.set(box, Date.now());
  if (life?.state !== 'gone') return false;
  markAgentGone(paneId, life.evidence ?? 'Claude Code is not running in the box');
  return true;
}
const aliveAt = new Map<string, number>();

/** The repo a cloud Session's box cloned: its Workspace's `origin` (the pane's cwd is the Workspace root). */
const repoOf = (o: Orchestrator) => originRepo(o.session?.path || '');

/** Mark a cloud pane as working when something is sent to it, so the bridge polls it at once. No-op for local panes. */
export function cloudActed(paneId: string) {
  instance?.bridge.markWorking(paneId);
}

/**
 * Server boot: pick up every cloud pane (Sessions from the fleet, Workers from the herdr snapshot), start the bridge,
 * take a spend reading, and reap orphans every 30 min. Without a snapshot the Workers are unknown, so nothing is reaped.
 */
export function startCloud(fleet: { orchestrators(): Orchestrator[]; on?(event: 'worker-gone', fn: (e: { paneId: string }) => void): unknown } & MirrorFleet) {
  liveSnapshot = () => fleet.snapshot;
  liveBoxes = () => [...fleet.orchestrators().map((o) => o.session?.cloud?.box).filter((b): b is string => !!b), ...(fleet.snapshot ? cloudWorkerPanes(fleet.snapshot as HerdrSnapshot).map((w) => w.boxId) : [])];
  // A Worker's pane closed: delete its box once its work is pushed (else keep it and raise a card).
  fleet.on?.('worker-gone', (e) => {
    if (!instance && !readInstaboxPrefs().enabled) return;
    void workerBoxes().onWorkerGone(e.paneId).catch((err) => console.error('[cloud] releasing a worker box:', redact((err as Error).message)));
  });
  // Dropped mirror tabs are put back from the first snapshot on, whether or not this server spawned them.
  const mirrors = mirrorWatch(fleet);
  fleet.cloudLink = (paneId) => mirrors.link(paneId);
  fleet.cloudLastScreen = (paneId) => {
    const box = mirrorPanes(fleet.snapshot ?? null).find((p) => p.paneId === paneId)?.boxId;
    return box ? lastScreens.get(box) : null;
  };
  const boxOf = (paneId: string) => mirrorPanes(fleet.snapshot ?? null).find((p) => p.paneId === paneId)?.boxId ?? null;
  fleet.cloudTranscript = async (paneId, working) => {
    const box = boxOf(paneId);
    if (!box) return null;
    const state = fleet.cloudLink?.(paneId)?.state;
    const t = transcripts();
    // A paused or deleted box is not asked, and `read` checks any other is running before its exec; a slow box is waited for a moment, then the messages already read are served.
    await Promise.race([t.read(box, { working, running: state !== 'paused' && state !== 'deleted' }), new Promise((r) => setTimeout(r, SLOW_READ_MS).unref?.())]);
    return t.get(box);
  };
  fleet.cloudChat = (paneId) => {
    const box = boxOf(paneId);
    if (!box) return null;
    return chatState({ chat: transcripts().get(box), linkState: fleet.cloudLink?.(paneId)?.state ?? null, screenAt: lastScreens.get(box)?.at ?? null });
  };
  mirrors.start();
  const run = async () => {
    const os = fleet.orchestrators().filter((o) => o.session?.cloud);
    const snap = await getSnapshot().catch(() => null);
    const workers = snap ? cloudWorkerPanes(snap) : [];
    if (!os.length && !workers.length && !instance && !readInstaboxPrefs().enabled) return;
    const { boxes, bridge } = cloud();
    for (const o of os) bridge.track(o.session!.cloud!.box, o.leadPaneId, o.status === 'working' ? 'working' : o.status === 'blocked' ? 'blocked' : 'idle');
    for (const w of workers) bridge.track(w.boxId, w.paneId, w.state);
    bridge.start();
    await boxes.check().catch(() => {});
    if (snap) await reap(fleet, workers.map((w) => w.boxId)).catch((err) => console.error('[cloud] reaper:', redact((err as Error).message)));
    await workerBoxes().sweep().catch((err) => console.error('[cloud] worker box sweep:', redact((err as Error).message)));
  };
  setTimeout(() => void run(), 10_000).unref?.();
  setInterval(() => void run(), 30 * 60_000).unref?.();
}

/**
 * Orphans: Shephrd's boxes whose Session (or Worker) has no tab any more. A paused or stopped orphan is deleted (nobody can reach
 * it); a running one is left for its 24h backstop, since something may still be pushing.
 */
async function reap(fleet: { orchestrators(): Orchestrator[] }, workerBoxes: string[]) {
  if (!instance) return;
  const live = new Set([...fleet.orchestrators().map((o) => o.session?.cloud?.box).filter(Boolean), ...workerBoxes]);
  for (const b of await instance.boxes.ours()) {
    // Worker boxes go through `worker-boxes.ts` (the pushed-work check first).
    if (live.has(b.id) || isWorkerBox(b) || b.state === 'running' || b.state === 'creating') continue;
    console.error(`[cloud] reaping orphaned box ${b.id} (${b.state}, session ${b.meta.shephrd_session ?? '?'}, request ${b.meta.shephrd_request ?? b.meta.shephrd_session ?? '?'})`);
    await instance.boxes.removeBox(b.id).catch((err) => console.error(`[cloud] reap ${b.id}:`, redact((err as Error).message)));
    instance.bridge.untrack(b.id);
  }
}
