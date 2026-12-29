import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import type {
  FallbackReason,
  Agent,
  AgentStatus,
  ChannelContent,
  ChatMessage,
  CloseCheck,
  CloudChatState,
  CloudLink,
  FeedPost,
  FleetState,
  HerdrStart,
  KnownWorkspace,
  OpenWorkspaceResult,
  Orchestrator,
  PaMessage,
  PaOrigin,
  PaStatus,
  ServerEvent,
  Verdict,
  Workspace,
} from '@shephrd/shared';
import { config } from './config.ts';
import { HerdrWatcher, createWorkspace, getSnapshot, isHerdrDisconnect, paneProcessInfo } from './herdr/client.ts';
import { deadAgents, markAgentAlive } from './cloud/agent-live.ts';
import { AGENT_EXITED, ExitedPanes } from './herdr/exited.ts';
import { UNKNOWN_AGENT_KIND, buildWorkspaces, ideasWorkspaceIds } from './herdr/model.ts';
import { HarnessDetector } from './herdr/harness-detect.ts';
import type { HerdrSnapshot } from './herdr/types.ts';
import type { HerdrAutostart } from './herdr/autostart.ts';
import { addPost } from './feed/store.ts';
import { updateFor, type LastCheck, type Update } from './feed/updates.ts';
import { StalledGate, UPDATE_TEXT_TIMEOUT_MS, stalledPrompt, updatePrompt, updateText, wakeLabel } from './pa/wake.ts';
import { getTracker, isHeadlessTranscript, locateTranscript, pruneTrackers, type TranscriptTracker } from './transcripts/claude.ts';
import { stats } from './transcripts/stats.ts';
import { keepTranscript, keptTranscript } from './transcripts/retained.ts';
import type { BoxChat } from './cloud/transcript.ts';
import { ScreenCache } from './herdr/screen-cache.ts';
import { StatePublisher } from './state-patch.ts';
import { dropOpencodeTracker, getOpencodeTracker, opencodePanes, type OpencodeTracker } from './transcripts/opencode.ts';
import { codexPanes, dropCodexTracker, getCodexTracker, type CodexTracker } from './transcripts/codex.ts';
import { devinPanes, dropDevinTracker, getDevinTracker, type DevinTracker } from './transcripts/devin.ts';
import { syncProjectItem } from './store/list-items.ts';
import { allPlans } from './store/plans.ts';
import { mergedAtOf } from './store/merged-prs.ts';
import { workspaceActivityAt } from './workspace-agent/last-activity.ts';
import { livePlan } from './store/plan-live.ts';
import { todosFor } from './store/session-todos.ts';
import type { TranscriptState } from './audit.ts';
import type { HerdrAgent } from './herdr/types.ts';
import { LayaRunner } from './triage/laya.ts';
import { STALL_MS, digestFacts, layaState } from './triage/digest.ts';
import { StatusChecks, type CheckSource } from './triage/status-check.ts';
import { closeCheck } from './tabs/close-check.ts';
import { WorkspaceProfiler, profilable } from './workspaces/profile.ts';
import { LogoFetcher } from './workspaces/logos.ts';
import { readRunnerPin } from './workspaces/runner-pin.ts';
import { cachedRepoRef, type RepoRef } from './workspaces/repo-identity.ts';
import { removeRepo, removedRepoKeys, restoreRepo } from './workspaces/removed-repos.ts';
import { RootError, checkDuplicateRepo, checkRoot, knownRoots } from './workspaces/open.ts';
import { db } from './store/db.ts';
import { typedByUser } from './transcripts/notice.ts';
import { executionOf } from './cloud/execution.ts';
import { nomacPeek } from './cloud/nomac.ts';

/**
 * The live model of every herdr agent, plus the Group chat rules: Status check Verdicts (and opened PRs)
 * become Updates, posted on each Orchestrator's behalf. A status flip alone posts nothing.
 * Emits `event` with a `ServerEvent` for SSE fan-out.
 */

/** Keep the end of a long text: a blocked prompt or a question sits at the bottom. */
const tail = (s: string, n: number) => (s.length > n ? `…${s.slice(-(n - 1))}` : s);

/** What the fleet engine needs from the PA to wake it for a Verdict (`Pa.wake`, #13). */
interface PaWaker {
  readonly status: PaStatus;
  wake(label: string, prompt: string, ws: Workspace | null, ifIdle: boolean, via?: PaMessage['via']): Promise<PaMessage | null> | null;
}

interface Seen {
  status: AgentStatus;
  sessionId: string | null;
  channel: Agent;
}

export class Fleet extends EventEmitter implements CheckSource {
  private laya = new LayaRunner((s) => {
    this.state.laya = s;
    this.publishState();
  });
  state: FleetState = { herdrConnected: false, herdrVersion: null, herdrStart: null, workspaces: [], laya: this.laya.status(), updatedAt: Date.now() };
  /** The Status check loop (triage/); its latest Verdict per Orchestrator is copied onto `state`. */
  readonly statusChecks = new StatusChecks(this, this.laya, (v) => this.applyVerdict(v));
  /** The last herdr snapshot, raw; the audit compares the model against it. */
  snapshot: HerdrSnapshot | null = null;
  /** When `snapshot` was last read (ms epoch); 0 before the first. Agent watches fail when it grows old (herdr down). */
  snapshotAt = 0;
  private seen = new Map<string, Seen>();
  private tabLabels = new Map<string, string>();
  private activity = new Map<string, number>();
  /** Per Orchestrator: what its Verdict depends on, to re-check it promptly when that changes. */
  private checkInputs = new Map<string, string>();
  /** Each Orchestrator's previous Status check, to post Updates on Verdict transitions only. */
  private lastChecks = new Map<string, LastCheck & { checkId: string }>();
  /** Orchestrators in the first herdr snapshot; their first Status check is a baseline and posts nothing. */
  private bootOrchestrators: Set<string> | null = null;
  private primed = new WeakSet<AnyTracker>();
  private watcher = new HerdrWatcher();
  /** Names the harness of agent panes nobody stamped, from their foreground process (`herdr/harness-detect.ts`). */
  private harnesses = new HarnessDetector();
  private refreshTimer: NodeJS.Timeout | null = null;
  /** Turns each change to `state` into a `state` or `state-patch` event, or nothing when nothing changed. */
  private statePublisher = new StatePublisher();
  /** The PA, once it has registered itself; Verdicts wake it (#13). */
  private pa: PaWaker | null = null;
  /** When Shephrd last woke the PA for each Stalled Orchestrator: at most once an hour. */
  private stalledGate = new StalledGate();
  /** Reads each new Workspace's project (name, GitHub repo) in the background. */
  private profiler = new WorkspaceProfiler(
    () => {
      this.applyProfiles(this.state.workspaces);
      this.publishState();
    },
    // Never fast-forward a checkout under an agent that is working in it.
    (root) => !this.state.workspaces.some((ws) => ws.root === root && ws.orchestrators.some((o) => o.agents.some((a) => a.status === 'working'))),
  );

  /** Finds each new Workspace's logo once (a headless read-only Claude Code run over its repo), and backfills the rest. */
  private logos = new LogoFetcher(() => {
    this.applyProfiles(this.state.workspaces);
    this.publishState();
  });

  /** Starts a Workspace's headless Workspace agent with an orientation turn (set by workspace-agent/routes.ts). */
  startWorkspaceAgent: ((workspaceId: string) => void) | null = null;
  /** Sends a Workspace's headless Workspace agent a message as if from you (set by workspace-agent/routes.ts; ideas/graduate.ts). */
  sendToWorkspaceAgent: ((workspaceId: string, text: string) => void) | null = null;

  /** Supplies each Project's phase (workspace-agent/phase.ts via Attention). */
  sessionPhase: ((o: Orchestrator) => Orchestrator['phase']) | null = null;

  /** Supplies each Workspace's headless Workspace agent state (workspace-agent/agent.ts). */
  workspaceAgentState: ((workspaceId: string) => Workspace['workspaceAgent']) | null = null;
  /** Set by the Workspace agent routes: recently closed Projects and Sessions of a Workspace (reopenable). */
  closedSessions: ((workspaceId: string) => Workspace['closedSessions']) | null = null;
  /** Set by the Workspace agent routes: the Session tracker's rows of a Workspace (workspace-agent/session-tracker.ts). */
  agentSessions: ((workspaceId: string, orchestrators: Orchestrator[]) => Workspace['agentSessions']) | null = null;
  /** Set by the reminders routes: a Workspace's active reminders and routines (the app's Automations section). */
  scheduled: ((workspaceId: string) => Workspace['scheduled']) | null = null;
  /** Set by the Workspace agent routes: attaches the decisions asked in a pane's chat to their messages (chat-decisions.ts). */
  decorateMessages: ((paneId: string, messages: ChatMessage[]) => ChatMessage[]) | null = null;
  /** Set by the prompt routes: the hook-captured prompt waiting on any of these panes (prompts/pending.ts). */
  pendingPrompt: ((paneIds: string[]) => Orchestrator['pendingPrompt']) | null = null;
  /** Set by `cloud/session.ts` `startCloud`: a cloud Session's mirror pane that is not attached to its box (`cloud/reattach.ts`). */
  cloudLink: ((paneId: string) => CloudLink | null) | null = null;
  /** Set by `cloud/session.ts`: a mirror pane's last attached screen (`cloud/last-screen.ts`), by pane id. */
  cloudLastScreen: ((paneId: string) => { text: string; at: number } | null) | null = null;
  /**
   * Set by `cloud/session.ts`: a cloud Session's chat, read from its box's own transcript over exec (`cloud/transcript.ts`).
   * Resolves with what has been read (rate-capped, never blank on a failed read), or null when the pane isn't a cloud
   * mirror. `working`: the agent is mid-turn, so it is read on the fast cap.
   */
  cloudTranscript: ((paneId: string, working: boolean) => Promise<BoxChat | null>) | null = null;
  /** Set by `cloud/session.ts`: where a cloud Session's chat comes from and why it may be empty (`SessionInfo.cloud.chat`). */
  cloudChat: ((paneId: string) => CloudChatState | null) | null = null;
  /** The last messages pushed per cloud pane, so `pollCloudChats` sends only what changed. */
  private cloudShown = new Map<string, { version: number; sent: Map<string, string> }>();

  /** The agents of the hidden `Ideas` herdr workspace (idea planning agents), from the last snapshot. Not in `state`. */
  ideaAgents: Agent[] = [];
  /** The herdr workspaces that are the hidden `Ideas` workspace, from the last snapshot. */
  ideasWorkspaceIds = new Set<string>();

  /** Called by the PA on construction, so Status check Verdicts can wake it. */
  attachPa(pa: PaWaker) {
    this.pa = pa;
  }

  /** Starts herdr when no herdr server answers (herdr/autostart.ts). Set before `start()`; null leaves herdr to you. */
  herdrAutostart: HerdrAutostart | null = null;

  start() {
    const autostart = this.herdrAutostart;
    // Once Shephrd has started herdr, connect now rather than after the watcher's backoff.
    const ensureHerdr = (reason: 'startup' | 'reconnect') =>
      void autostart?.ensure(reason).then((r) => r === 'started' && this.watcher.kick());
    autostart?.on('status', (s: HerdrStart | null) => {
      this.state.herdrStart = s;
      this.publishState();
    });
    this.state.herdrStart = autostart?.status ?? null;
    ensureHerdr('startup');
    this.watcher.on('connected', () => {
      this.state.herdrConnected = true;
      this.scheduleRefresh(0);
    });
    this.watcher.on('disconnected', () => {
      this.state.herdrConnected = false;
      this.publishState();
      // herdr went away (or never came up): start it again, rate-limited inside `ensure`.
      ensureHerdr('reconnect');
    });
    this.watcher.on('change', () => this.scheduleRefresh(config.snapshotDebounceMs));
    this.watcher.start();
    // Safety net: herdr does not emit an event for every agent status flip.
    setInterval(() => this.scheduleRefresh(0), 5000);
    this.pollTranscripts();
    this.pollCloud();
    this.statusChecks.start(config.statusCheckMs, config.statusCheckFirstMs);
  }

  private emitEvent(ev: ServerEvent) {
    this.emit('event', ev);
  }

  private scheduleRefresh(delay: number) {
    if (this.refreshTimer) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.refresh().catch((err) => {
        // herdr closed the socket under us (restart): the 5 s safety-net refresh and the watcher's reconnect catch up.
        if (isHerdrDisconnect(err)) return;
        console.error('[fleet] snapshot failed:', err.message);
      });
    }, delay);
  }

  /** An unstamped agent (a Lead or Co-located agent) by pane id. */
  channel(paneId: string): Agent | undefined {
    return this.seen.get(paneId)?.channel;
  }

  /**
   * The transcript reader for an agent: Claude Code JSONL by session id; OpenCode's and Devin's databases and Codex's
   * rollout JSONL by session id or cwd. Any other harness (gemini, droid, …) has none and is shown as its terminal.
   */
  private trackerFor(agent: { agent: string; sessionId: string | null; cwd: string; paneId?: string }): AnyTracker | null {
    // A pane runs interactive Claude Code: never hand it a headless (Agent SDK) transcript herdr bound to it by mistake.
    if (agent.agent === 'claude' && agent.sessionId) return getTracker(agent.sessionId, agent.cwd, { pane: true });
    if (!agent.paneId) return null;
    if (agent.agent === 'opencode') return getOpencodeTracker(agent.paneId, agent.sessionId, agent.cwd);
    if (agent.agent === 'codex') return getCodexTracker(agent.paneId, agent.sessionId, agent.cwd);
    if (agent.agent === 'devin') return getDevinTracker(agent.paneId, agent.sessionId, agent.cwd);
    return null;
  }

  /** Screen reads for agents read from their screen (`herdr/screen-cache.ts`). */
  private screens = new ScreenCache();
  private exited = new ExitedPanes({ processInfo: paneProcessInfo });

  /**
   * Whether this pane's agent process is gone (herdr still lists the pane; its terminal is just the shell). Such a pane
   * is not read, polled or answered as an agent. Never true for a cloud mirror pane: a shell there is a dropped link.
   */
  agentExited(paneId: string): Promise<boolean> {
    const pane = this.snapshot?.panes.find((p) => p.pane_id === paneId);
    if (!pane) return Promise.resolve(false);
    return this.exited.check(paneId, pane.tokens?.shephrd_runner === 'cloud');
  }

  /** Why an agent's chat comes from its screen, not a transcript (`FallbackReason`). */
  private fallbackReason(kind: string | undefined, sessionId: string | null, cwd: string): FallbackReason {
    if (!kind || kind === UNKNOWN_AGENT_KIND) return 'not-an-agent';
    if (kind === 'opencode') return 'opencode-not-found';
    if (kind === 'codex') return 'codex-not-found';
    if (kind === 'devin') return 'devin-not-found';
    if (kind !== 'claude') return 'no-transcript-harness';
    if (!sessionId) return 'no-session';
    const file = locateTranscript(sessionId, cwd);
    if (!file) return 'transcript-not-found';
    return isHeadlessTranscript(file) ? 'headless-refused' : 'transcript-not-found';
  }

  /**
   * The last `lines` of a pane's screen, for an agent with no transcript to read: counted as a fallback (with why) and
   * read through the screen cache, keyed on herdr's view of the pane, so an unchanged screen isn't read again.
   */
  private async screenOf(paneId: string, lines: number, ch?: { kind: string; sessionId: string | null; cwd: string }): Promise<string> {
    if (this.cloudLink?.(paneId)) return this.cloudLastScreen?.(paneId)?.text ?? '';
    const pane = this.snapshot?.panes.find((p) => p.pane_id === paneId);
    // A closed pane can never resolve: nothing to read and nothing to count.
    if (this.snapshot && !pane) return '';
    if (await this.agentExited(paneId)) return AGENT_EXITED;
    const h = this.herdrAgent(paneId);
    const kind = ch?.kind ?? h?.agent;
    const sessionId = ch?.sessionId ?? h?.agent_session?.value ?? null;
    const cwd = ch?.cwd ?? h?.cwd ?? '';
    // A cloud Session's mirror pane shows the box's agent: it has no local transcript by design, so its screen is the chat.
    const reason = pane?.tokens?.shephrd_runner === 'cloud' ? 'cloud-pane' : this.fallbackReason(kind, sessionId, cwd);
    stats.fallback(paneId, reason, sessionId, cwd || null);
    const signal = `${pane?.revision ?? ''}:${h?.state_change_seq ?? ''}:${h?.agent_status ?? ''}:${h?.terminal_title_stripped ?? ''}`;
    return this.screens.get(paneId, lines, signal);
  }

  /** Whether an agent's conversation can be read (`audit.ts` explains the states). */
  transcriptState(paneId: string): TranscriptState {
    const h = this.herdrAgent(paneId);
    if (!h) return 'missing';
    if (!TRANSCRIPT_KINDS.has(h.agent)) return 'terminal';
    const sessionId = h.agent_session?.value ?? null;
    // Claude Code always has a session id once herdr detects it; OpenCode, Codex and Devin may not (found by cwd).
    if (h.agent === 'claude' && !sessionId) return 'missing';
    if (this.trackerFor({ agent: h.agent, sessionId, cwd: h.cwd, paneId })) return 'ok';
    return h.agent_status === 'working' ? 'missing' : 'pending';
  }

  /**
   * The harness's own session id for a pane, as its transcript reader found it: herdr's when it reports one, else the
   * Codex rollout or Devin session located by cwd. Null when there is no transcript.
   */
  transcriptSessionOf(paneId: string): string | null {
    const h = this.herdrAgent(paneId);
    if (!h) return null;
    return this.trackerFor({ agent: h.agent, sessionId: h.agent_session?.value ?? null, cwd: h.cwd, paneId })?.sessionId ?? null;
  }

  /** Every herdr agent by pane, stamped (Workers) included; the last snapshot's. */
  herdrAgent(paneId: string): HerdrAgent | undefined {
    return this.snapshot?.agents.find((a) => a.pane_id === paneId);
  }

  /** The Orchestrator (tab) a pane's agent belongs to, following a Worker's Parent stamp to its spawner's tab. */
  orchestratorOf(paneId: string): Orchestrator | undefined {
    const all = this.orchestrators();
    const direct = all.find((o) => o.agents.some((a) => a.paneId === paneId) || o.spawned.some((w) => w.paneId === paneId));
    if (direct) return direct;
    const parent = this.herdrAgent(paneId)?.tokens?.fleet_parent;
    return parent ? all.find((o) => o.agents.some((a) => a.paneId === parent)) : undefined;
  }

  /** Something changed in herdr that the socket subscription doesn't stream globally (the herdr plugin's hook). */
  refreshNow() {
    this.scheduleRefresh(0);
  }

  /** Read a fresh herdr snapshot now and wait for the model to be rebuilt from it. */
  async sync(): Promise<void> {
    await this.refresh();
  }

  /** Push the current state to viewers now (a plan was reported, a meeting changed). */
  publishStateSoon() {
    // Any field that changed goes out (`StatePublisher` diffs every Workspace field), so nothing needs forcing.
    this.publishState();
  }

  /** NoMac's last reading for a Workspace folder (refreshed in the background; republishes when it changes). */
  private nomacOf(root: string | null) {
    return nomacPeek(root, () => this.publishStateSoon());
  }

  /** The Workspace an Orchestrator is in. */
  workspaceOf(o: Orchestrator): Workspace | undefined {
    return this.state.workspaces.find((ws) => ws.id === o.workspaceId);
  }

  private repoRefOf = cachedRepoRef();
  /** herdr workspace id → its repo, from the last snapshot (merging, and `removeWorkspace`). */
  private repoRefs = new Map<string, RepoRef>();

  /**
   * The repo each herdr workspace's panes are in (`repoRef`: git common dir, then origin), so Workspaces merge by repo
   * however herdr saw the first pane. A workspace whose panes are in several repos takes the most common one.
   */
  private async resolveRepos(snap: HerdrSnapshot): Promise<Map<string, RepoRef>> {
    const out = new Map<string, RepoRef>();
    await Promise.all(snap.workspaces.map(async (ws) => {
      const cwds = [...new Set(snap.panes.filter((p) => p.workspace_id === ws.workspace_id).map((p) => p.cwd).filter(Boolean))];
      const refs = (await Promise.all(cwds.map((c) => this.repoRefOf(c)))).filter((r): r is RepoRef => !!r);
      const tally = new Map<string, { ref: RepoRef; n: number }>();
      for (const r of refs) tally.set(r.key, { ref: r, n: (tally.get(r.key)?.n ?? 0) + 1 });
      const best = [...tally.values()].sort((a, b) => b.n - a.n)[0];
      if (best) out.set(ws.workspace_id, best.ref);
    }));
    return out;
  }

  /**
   * `DELETE /workspaces/:id`: the Workspace leaves `state` and stays gone (recorded by repo key, so a herdr workspace
   * that comes back, or a second one on the same repo, does not bring it back). Never closes a herdr workspace or pane.
   * Opening the repo again (`openWorkspace`) clears it. False for an unknown Workspace.
   */
  async removeWorkspace(id: string): Promise<boolean> {
    if (!this.workspace(id)) return false;
    removeRepo(this.repoRefs.get(id)?.key ?? `workspace:${id}`);
    await this.sync();
    return true;
  }

  private async refresh() {
    const snap = withDeadAgents(await getSnapshot());
    this.state.herdrConnected = true;
    this.state.herdrVersion = snap.version;
    const first = this.snapshot === null;
    this.snapshot = snap;
    this.snapshotAt = Date.now();
    // A pane it stamps shows its harness from the next snapshot on.
    void this.harnesses.observe(snap).then((stamped) => {
      if (stamped.length) this.scheduleRefresh(0);
    });

    const now = Date.now();
    this.repoRefs = await this.resolveRepos(snap);
    const built = buildWorkspaces(
      snap,
      (a) => {
        let t = this.activity.get(a.pane_id);
        if (t === undefined) {
          // Unknown for agents already running at boot; a new agent's arrival counts as activity.
          t = first ? 0 : now;
          this.activity.set(a.pane_id, t);
        }
        // A transcript's last write is real activity even before the tracker is first polled (#23).
        const tracker = this.trackerFor({ agent: a.agent, sessionId: a.agent_session?.value ?? null, cwd: a.cwd, paneId: a.pane_id });
        return Math.max(t, tracker ? transcriptWrittenAt(tracker) : 0);
      },
      (a) => !!this.trackerFor({ agent: a.agent, sessionId: a.agent_session?.value ?? null, cwd: a.cwd, paneId: a.pane_id }),
      this.repoRefs,
    );
    // The hidden `Ideas` herdr workspace (ideas/agent.ts) is not a Workspace: it is left out of `state`, so no list,
    // Status check, feed post or Workspace agent ever sees it. Its agents stay readable by pane id (`channel`, chats).
    const hidden = ideasWorkspaceIds(snap);
    const removed = removedRepoKeys();
    const workspaces = built.filter((ws) => !hidden.has(ws.id) && !removed.has(this.repoRefs.get(ws.id)?.key ?? `workspace:${ws.id}`));
    this.ideaAgents = built.filter((ws) => hidden.has(ws.id)).flatMap((ws) => ws.orchestrators.flatMap((o) => o.agents));
    this.ideasWorkspaceIds = hidden;
    // Each Orchestrator carries the latest plan its Lead agent reported (report_plan).
    const plans = allPlans();
    // …with its live Workers joined in (store/plan-live.ts): a todo a Worker is on shows running, owned by it.
    for (const ws of workspaces) {
      for (const o of ws.orchestrators) {
        const plan = plans.get(o.id) ?? null;
        o.plan = plan && o.spawned.length ? livePlan(plan, o.spawned) : plan;
      }
    }
    // …and its living todo list (the todo_* tools); left off until the first item.
    const todos = todosFor(workspaces.flatMap((ws) => ws.orchestrators.map((o) => o.id)));
    for (const ws of workspaces) for (const o of ws.orchestrators) if (todos.has(o.id)) o.todos = todos.get(o.id);
    // Where each one and its Workers run (Instabox box, local, NoMac): the Session tab's indicator.
    for (const ws of workspaces) {
      const nomac = ws.orchestrators.some((o) => o.level === 'project') ? this.nomacOf(ws.root) : null;
      for (const o of ws.orchestrators) o.execution = executionOf(o, nomac);
    }
    for (const ws of workspaces) {
      for (const o of ws.orchestrators) {
        const verdict = this.statusChecks.verdict(o.id);
        if (verdict) o.verdict = verdict;
      }
    }
    this.profiler.observe(workspaces.map((ws) => ws.root));
    // A new Workspace, or one with no logo yet (the backfill), gets its logo run once.
    this.logos.observe(
      workspaces.map((ws) => ({ id: ws.id, root: ws.root, names: [ws.name, ws.profile?.name] })),
      profilable,
    );
    // The app starting: sync every checkout with its remote and re-profile what moved.
    if (first) this.profiler.refreshAll(workspaces.map((ws) => ws.root));
    this.applyProfiles(workspaces);
    if (this.workspaceAgentState) for (const ws of workspaces) ws.workspaceAgent = this.workspaceAgentState(ws.id);
    if (this.closedSessions) for (const ws of workspaces) ws.closedSessions = this.closedSessions(ws.id);
    if (this.agentSessions) for (const ws of workspaces) ws.agentSessions = this.agentSessions(ws.id, ws.orchestrators);
    for (const ws of workspaces) ws.lastActivityAt = workspaceActivityAt(ws, mergedAtOf);
    if (this.scheduled) for (const ws of workspaces) ws.scheduled = this.scheduled(ws.id);
    for (const ws of workspaces) ws.runnerDefault = readRunnerPin(ws.root);
    // A hook-captured prompt is waiting on its Lead or a Worker: it needs you, even while herdr still says working.
    if (this.pendingPrompt) {
      for (const ws of workspaces) {
        for (const o of ws.orchestrators) {
          o.pendingPrompt = this.pendingPrompt([...o.agents.map((a) => a.paneId), ...o.spawned.map((w) => w.paneId)]);
          if (o.pendingPrompt) o.needsYou = true;
        }
      }
    }
    // A cloud Session whose tab dropped its connection says so (`SessionInfo.cloud.link`), instead of looking stuck.
    if (this.cloudLink) {
      for (const ws of workspaces) {
        for (const o of ws.orchestrators) {
          const link = o.session?.cloud ? this.cloudLink(o.leadPaneId) : null;
          if (link) o.session!.cloud!.link = link;
          const chat = o.session?.cloud ? this.cloudChat?.(o.leadPaneId) : null;
          if (chat) o.session!.cloud!.chat = chat;
        }
      }
    }
    if (this.sessionPhase) for (const ws of workspaces) for (const o of ws.orchestrators) if (o.level === 'project') o.phase = this.sessionPhase(o);
    // Each Project as a todo-list item: completion recorded once, archive state, progress from its children.
    for (const ws of workspaces) for (const o of ws.orchestrators) if (o.level === 'project') Object.assign(o, syncProjectItem(o));
    this.state.workspaces = workspaces;
    const ids = new Set(workspaces.flatMap((ws) => ws.orchestrators.map((o) => o.id)));
    this.bootOrchestrators ??= ids;
    for (const id of [...this.lastChecks.keys()]) if (!ids.has(id)) this.lastChecks.delete(id);

    const current = new Map<string, Agent>();
    for (const ws of workspaces) {
      for (const o of ws.orchestrators) {
        for (const a of o.agents) current.set(a.paneId, a);
      }
    }
    for (const a of this.ideaAgents) current.set(a.paneId, a);

    if (!first) this.diff(current);
    if (!first) this.diffTopology(workspaces);
    else this.rememberTopology(workspaces);

    // A status flip makes the last Verdict stale; re-check that Orchestrator now rather than at the next pass.
    for (const ws of workspaces) {
      for (const o of ws.orchestrators) {
        const inputs = [
          o.agents.map((a) => a.status).join(','),
          o.needsYou,
          o.spawned.map((s) => s.status).join(','),
          o.spawnCount.planners.inProcess,
          snap.tabs.find((t) => t.tab_id === o.id)?.label ?? '',
        ].join('|');
        const before = this.checkInputs.get(o.id);
        this.checkInputs.set(o.id, inputs);
        if (!first && before !== undefined && before !== inputs) this.statusChecks.checkSoon(o.id);
      }
    }
    for (const id of [...this.checkInputs.keys()]) if (!ids.has(id)) this.checkInputs.delete(id);

    for (const [paneId, channel] of current) {
      this.seen.set(paneId, { status: channel.status, sessionId: channel.sessionId, channel });
    }
    for (const paneId of [...this.seen.keys()]) if (!current.has(paneId)) this.seen.delete(paneId);
    this.exited.keepOnly(new Set(snap.panes.map((p) => p.pane_id)));
    for (const id of deadAgents().keys()) if (!snap.panes.some((p) => p.pane_id === id)) markAgentAlive(id);
    for (const tab of snap.tabs) this.tabLabels.set(tab.tab_id, tab.label);

    this.publishState();
  }

  // ---- Status checks (CheckSource) ----------------------------------------------

  orchestrators(): Orchestrator[] {
    return this.state.workspaces.flatMap((ws) => ws.orchestrators);
  }

  tabLabel(tabId: string): string {
    return this.tabLabels.get(tabId) ?? '';
  }

  /**
   * The Lead agent's last reply from its transcript, as the transcript poll last read it (refreshing here
   * would swallow messages the poll has yet to push). Agents without a transcript give their pane's tail.
   */
  async lastMessage(paneId: string): Promise<string | null> {
    const ch = this.channel(paneId);
    if (!ch) return null;
    const tracker = this.trackerFor({ agent: ch.kind, sessionId: ch.sessionId, cwd: ch.cwd, paneId: ch.paneId });
    if (tracker) return tracker.lastAssistantText();
    const screen = await this.screenOf(paneId, 60, { kind: ch.kind, sessionId: ch.sessionId, cwd: ch.cwd }).catch(() => '');
    return screen.trimEnd().split('\n').slice(-15).join('\n') || null;
  }

  /**
   * When the user last typed into a pane's conversation (ms epoch), or null: Shephrd's own turns (`[shephrd] …`,
   * `[from the Workspace agent] …`) don't count. As the transcript poll last read it.
   */
  lastUserPromptAt(paneId: string): number | null {
    const ch = this.channel(paneId);
    if (!ch) return null;
    const tracker = this.trackerFor({ agent: ch.kind, sessionId: ch.sessionId, cwd: ch.cwd, paneId: ch.paneId });
    for (let i = (tracker?.messages.length ?? 0) - 1; i >= 0; i--) {
      const m = tracker!.messages[i]!;
      if (m.role === 'user' && typedByUser(m.text)) return m.ts;
    }
    return null;
  }

  /**
   * Latest activity of the Orchestrator's agents, or their transcript files' last write. The activity clock
   * alone starts at 0 for agents already running when the server started, until their status changes.
   */
  lastMoved(o: Orchestrator): number {
    let t = o.lastActivityAt;
    for (const a of o.agents) {
      const tracker = this.trackerFor({ agent: a.kind, sessionId: a.sessionId, cwd: a.cwd, paneId: a.paneId });
      t = Math.max(t, tracker?.lastWriteAt ?? 0);
    }
    return t;
  }

  private applyVerdict(verdict: Verdict) {
    const o = this.orchestrators().find((x) => x.id === verdict.orchestratorId);
    if (!o) return;
    o.verdict = verdict;
    const prev = this.lastChecks.get(o.id);
    // A correction re-sends the same check; only a new Status check can post.
    if (prev?.checkId !== verdict.checkId) {
      const label = this.tabLabel(o.id);
      this.lastChecks.set(o.id, { checkId: verdict.checkId, verdict: verdict.verdict, label });
      const baseline = !prev && !!this.bootOrchestrators?.has(o.id);
      const update = baseline ? null : updateFor(prev ?? null, verdict, label);
      if (update) void this.postUpdate(o, update, verdict);
      // Stalled wakes the PA on every check, the boot baseline included, but at most once an hour per Orchestrator.
      if (verdict.verdict === 'stalled') {
        this.wakeForStalled(o, verdict).catch((err) => console.error('[fleet] waking the PA for a Stalled Orchestrator failed:', (err as Error).message));
      }
    }
    this.publishState();
  }

  /** The app was opened: sync and re-profile every Workspace, unless that happened in the last few minutes. */
  refreshWorkspaces() {
    this.profiler.refreshAll(this.state.workspaces.map((ws) => ws.root));
    this.applyProfiles(this.state.workspaces);
    this.publishState();
  }

  /** Copy each Workspace's profile and logo onto it. */
  private applyProfiles(workspaces: Workspace[]) {
    for (const ws of workspaces) {
      const logo = this.logos.logo(ws.id, ws.root);
      if (logo) ws.logo = logo;
      else delete ws.logo;
      const profile = this.profiler.profile(ws.root, logo?.url ?? null);
      if (profile) ws.profile = profile;
      else delete ws.profile;
    }
  }

  /** Repos Shephrd has had a Workspace on that aren't open now (`GET /workspaces/known`). */
  knownWorkspaces(): KnownWorkspace[] {
    return knownRoots(db, { open: this.openRoots(), name: (root) => this.profiler.profile(root)?.name ?? null });
  }

  private opening = new Set<string>();

  /**
   * `POST /workspaces`: a herdr workspace on an existing repo under home (`checkRoot`), labelled with the folder name.
   * Waits for the next snapshot so the new Workspace is in `state` when this returns. Throws `RootError`.
   */
  async openWorkspace(input: unknown, opts: { allowDuplicateRepo?: boolean } = {}): Promise<OpenWorkspaceResult> {
    const live = this.state.workspaces.map((ws) => ({ id: ws.id, name: ws.name, root: ws.root }));
    let root: string;
    try {
      root = checkRoot(input, { open: this.openRoots() });
    } catch (err) {
      // A subfolder of a repo is "not a git repo" to checkRoot: name the Workspace that has the repo instead. No override:
      // a Workspace can't open there either way.
      if (err instanceof RootError && err.status === 422) await checkDuplicateRepo(input, live, false, 'inside_open_repo');
      throw err;
    }
    await checkDuplicateRepo(root, live, opts.allowDuplicateRepo);
    if (this.opening.has(root)) throw new RootError(409, 'That repo is already being opened.');
    this.opening.add(root);
    try {
      const { workspaceId } = await createWorkspace(root, path.basename(root));
      // A repo the user removed comes back when they open it again.
      const ref = await this.repoRefOf(root);
      if (ref) restoreRepo(ref.key);
      restoreRepo(`workspace:${workspaceId}`);
      await this.sync();
      return { workspaceId, root };
    } finally {
      this.opening.delete(root);
    }
  }

  private openRoots(): { id: string; root: string | null }[] {
    return this.state.workspaces.map((ws) => ({ id: ws.id, root: ws.root }));
  }

  /** The Workspace's logo file (the 256 px PNG, or the original file with `original`), or null. */
  workspaceLogo(id: string, original = false): { file: string; type: string } | null {
    const ws = this.workspace(id);
    return ws ? this.logos.file(ws.id, ws.root, original) : null;
  }

  /** "Refetch logo": run the Workspace's logo run again now. Null for an unknown Workspace, false when it has no repo. */
  refetchLogo(id: string): boolean | null {
    const ws = this.workspace(id);
    if (!ws) return null;
    const ok = this.logos.refetch(ws.id, ws.root, profilable);
    if (ok) {
      this.applyProfiles(this.state.workspaces);
      this.publishState();
    }
    return ok;
  }

  workspaceRoot(id: string): string | null {
    return this.workspace(id)?.root ?? null;
  }

  runnerPinChanged(id: string) {
    const ws = this.workspace(id);
    if (!ws) return;
    ws.runnerDefault = readRunnerPin(ws.root);
    this.publishState();
  }

  private workspace(id: string): Workspace | null {
    return this.state.workspaces.find((w) => w.id === id) ?? null;
  }

  private async postUpdate(o: Orchestrator, update: Update, verdict: Verdict) {
    let detail: string | null = null;
    if (update.kind === 'needs-you') {
      // What it's asking: the blocked prompt on the Lead's pane, else its last message.
      try {
        const lead = o.agents[0];
        detail =
          lead?.status === 'blocked'
            ? (await this.screenOf(o.leadPaneId, 40)).trimEnd().split('\n').slice(-18).join('\n') || null
            : await this.lastMessage(o.leadPaneId);
      } catch (err) {
        console.error('[fleet] reading what needs you failed:', (err as Error).message);
      }
    }
    let text = update.text;
    if (update.kind === 'needs-you' || update.kind === 'run-done') {
      // The PA writes the text; the template stands whenever it can't, in time or at all.
      const shown = detail ?? (await this.lastMessage(o.leadPaneId).catch(() => null));
      text = (await this.paUpdateText(o, verdict, update.text, shown && tail(shown, 1200))) ?? text;
    }
    this.post(o, update.kind, text, detail && tail(detail, 1200));
  }

  /**
   * The PA's text for a Needs-you or Run-done Update, or null for the template: when the PA can't run, is busy with
   * another turn, fails, or takes longer than `UPDATE_TEXT_TIMEOUT_MS`. Its late reply still lands in the PA chat.
   */
  private async paUpdateText(o: Orchestrator, v: Verdict, template: string, detail: string | null): Promise<string | null> {
    const reply = this.pa?.wake(wakeLabel(o, v, 'Asked it to write the Update.'), updatePrompt(o, v, template, detail), this.workspace(o.workspaceId), true);
    if (!reply) return null;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), UPDATE_TEXT_TIMEOUT_MS);
    });
    const m = await Promise.race([reply, late]);
    clearTimeout(timer);
    if (!m || m.error) return null;
    return updateText(m.text);
  }

  /**
   * Stalled: wake the PA, unprompted, with the Orchestrator's digest, its Verdict and the Standing instructions. It
   * may send one Revive request, which its tool announces in the Group chat. Shephrd wakes it at most once per
   * Orchestrator per hour (`StalledGate`); within the hour a Stalled Verdict wakes nothing.
   */
  private async wakeForStalled(o: Orchestrator, v: Verdict) {
    const pa = this.pa;
    if (!pa || !this.stalledGate.due(o.id)) return;
    const moved = this.lastMoved(o);
    const lastMessage = await this.lastMessage(o.leadPaneId).catch(() => null);
    // Unknown movement: the Verdict already says it has been quiet for at least STALL_MS.
    const digest = layaState(digestFacts(o, this.tabLabel(o.id), lastMessage, moved ? Date.now() - moved : STALL_MS));
    if (!this.stalledGate.due(o.id)) return;
    const reply = pa.wake(
      wakeLabel(o, v, 'It may send one Revive request.'),
      stalledPrompt(o, v, digest, pa.status.standingInstructions),
      this.workspace(o.workspaceId),
      false,
      // What it did about this Orchestrator shows in its Workspace's Group chat (the Update wakes don't: their reply is the Update).
      'group-chat',
    );
    if (reply) this.stalledGate.record(o.id);
  }

  private publishState() {
    const now = Date.now();
    const prevUpdatedAt = this.state.updatedAt;
    this.state.updatedAt = now;
    const ev = this.statePublisher.next(this.state, now);
    // Nothing changed: `updatedAt` stays when the state was last sent.
    if (!ev) this.state.updatedAt = prevUpdatedAt;
    else this.emitEvent(ev);
  }

  /** An Update in the Group chat, on the Orchestrator's behalf. The PA's `post_update` tool writes through here too. */
  post(o: Orchestrator, kind: FeedPost['kind'], text: string, detail: string | null = null, paneId = o.leadPaneId) {
    const post = addPost({
      workspaceId: o.workspaceId,
      kind,
      paneId,
      orchestratorId: o.id,
      author: o.name,
      role: 'orchestrator',
      text,
      detail,
    });
    this.emitEvent({ type: 'feed', post });
  }

  /**
   * The PA's announcement in a Workspace's Group chat: a fallback command as it runs (`pa-command`) or a Message it
   * sent through Shephrd's tools (`pa-action`), tagged with its turn's origin. `o` names the Orchestrator it was about.
   */
  postPa(workspaceId: string, kind: 'pa-command' | 'pa-action', text: string, detail: string | null, origin: PaOrigin, o?: Orchestrator) {
    const post = addPost({
      workspaceId,
      kind,
      paneId: o?.leadPaneId ?? null,
      orchestratorId: o?.id ?? null,
      author: 'PA',
      role: 'pa',
      text,
      detail,
      origin,
    });
    this.emitEvent({ type: 'feed', post });
    return post;
  }

  /** Keep the activity clock: a new agent or a status flip counts as activity, but posts nothing. */
  /** Previous Orchestrators (by id → name and Workspace) and Workers (by pane → status), for `diffTopology`. */
  private lastOrchestrators = new Map<string, { name: string; workspaceId: string }>();
  private lastWorkers = new Map<string, { status: AgentStatus; orchestratorId: string }>();

  private rememberTopology(workspaces: Workspace[]) {
    this.lastOrchestrators = new Map(workspaces.flatMap((ws) => ws.orchestrators.map((o) => [o.id, { name: o.name, workspaceId: ws.id }] as const)));
    this.lastWorkers = new Map(workspaces.flatMap((ws) => ws.orchestrators.flatMap((o) => o.spawned.map((w) => [w.paneId, { status: w.status, orchestratorId: o.id }] as const))));
  }

  /**
   * For Shephrd's listeners: tabs opened and closed (`orchestrator-added` / `orchestrator-removed`) and Worker status
   * changes (`worker-status`). Member agents' changes come from `diff`.
   */
  private diffTopology(workspaces: Workspace[]) {
    const prevO = this.lastOrchestrators;
    const prevW = this.lastWorkers;
    this.rememberTopology(workspaces);
    for (const ws of workspaces) {
      for (const o of ws.orchestrators) {
        if (!prevO.has(o.id)) this.emit('orchestrator-added', { orchestrator: o });
        for (const w of o.spawned) {
          const before = prevW.get(w.paneId);
          if (!before) this.emit('worker-status', { orchestrator: o, worker: w, from: null, to: w.status });
          else if (before.status !== w.status) this.emit('worker-status', { orchestrator: o, worker: w, from: before.status, to: w.status });
        }
      }
    }
    for (const [id, o] of prevO) if (!this.lastOrchestrators.has(id)) this.emit('orchestrator-removed', { id, ...o });
    for (const [paneId, w] of prevW) if (!this.lastWorkers.has(paneId)) this.emit('worker-gone', { paneId, ...w });
  }

  private diff(current: Map<string, Agent>) {
    const now = Date.now();
    for (const [paneId, channel] of current) {
      const prev = this.seen.get(paneId);
      if (!prev) {
        this.activity.set(paneId, now);
        continue;
      }
      if (prev.status !== channel.status) {
        this.activity.set(paneId, now);
        channel.lastActivityAt = now;
        // For Shephrd's listeners (Workspace agent reports, attention feed): a member agent changed status.
        const o = this.orchestrators().find((x) => x.agents.some((a) => a.paneId === paneId));
        if (o) this.emit('agent-status', { orchestrator: o, agent: channel, from: prev.status, to: channel.status });
      }
    }
  }

  /** Read each cloud Session's chat over exec (capped per box) and push what changed, as a local tracker's messages are. */
  private async pollCloudChats() {
    const read = this.cloudTranscript;
    if (!read) return;
    const one = async (o: Orchestrator) => {
      const paneId = o.leadPaneId;
      const chat = await read(paneId, o.status === 'working').catch(() => null);
      if (!chat) return;
      if (chat.messages.length) this.keepCloud(paneId, chat);
      const prev = this.cloudShown.get(paneId);
      if (prev?.version === chat.version) return;
      const sent = new Map<string, string>();
      const changed: ChatMessage[] = [];
      for (const m of chat.messages) {
        const j = JSON.stringify(m);
        sent.set(m.id, j);
        if (prev && prev.sent.get(m.id) !== j) changed.push(m);
      }
      this.cloudShown.set(paneId, { version: chat.version, sent });
      if (!changed.length) return;
      this.activity.set(paneId, Date.now());
      const shown = this.decorateMessages ? this.decorateMessages(paneId, changed) : changed;
      this.emitEvent({ type: 'messages', paneIds: [paneId], sessionId: chat.sessionId, messages: shown });
    };
    await Promise.all(this.orchestrators().filter((o) => o.session?.cloud).map(one));
  }

  /** Keep a cloud chat as a local one is kept: its box, and the transcript in it, go when the Session closes. */
  private keepCloud(paneId: string, chat: BoxChat) {
    keepTranscript(paneId, { kind: 'claude', sessionId: chat.sessionId, cwd: this.herdrAgent(paneId)?.cwd ?? '', messages: chat.messages });
  }

  /** The cloud chats' own loop, beside `pollTranscripts`: a slow box must not hold up the local agents' chats. */
  private pollCloud() {
    const loop = () =>
      this.pollCloudChats()
        .catch((err) => console.error('[fleet] cloud chat poll failed:', err.message))
        .finally(() => setTimeout(loop, config.transcriptPollMs));
    loop();
  }

  /** Poll transcripts of live claude, opencode, codex and devin agents and push new messages to viewers. */
  private pollTranscripts() {
    const tick = async () => {
      // Claude agents are keyed by session (two panes can share one); the others by pane.
      const bySession = new Map<string, { paneIds: string[]; channel: Agent }>();
      for (const { channel } of this.seen.values()) {
        const key = channel.kind === 'claude' ? channel.sessionId : TRANSCRIPT_KINDS.has(channel.kind) ? `pane:${channel.paneId}` : null;
        if (!key) continue;
        const entry = bySession.get(key);
        if (entry) entry.paneIds.push(channel.paneId);
        else bySession.set(key, { paneIds: [channel.paneId], channel });
      }
      for (const { paneIds, channel } of bySession.values()) {
        const tracker = this.trackerFor({ agent: channel.kind, sessionId: channel.sessionId, cwd: channel.cwd, paneId: channel.paneId });
        if (!tracker) continue;
        const sessionId = tracker.sessionId;
        const changed = await tracker.refresh();
        for (const id of paneIds) keepTranscript(id, { kind: channel.kind, sessionId, cwd: channel.cwd, messages: tracker.messages });
        const wasPrimed = this.primed.has(tracker);
        this.primed.add(tracker);
        if (!wasPrimed || changed.length === 0) continue;
        for (const id of paneIds) this.activity.set(id, Date.now());
        let shown = changed;
        if (this.decorateMessages) for (const id of paneIds) shown = this.decorateMessages(id, shown);
        this.emitEvent({ type: 'messages', paneIds, sessionId, messages: shown });
        const o = this.orchestrators().find((x) => x.id === channel.tabId);
        if (o) {
          for (const m of changed) {
            if (!m.prUrl) continue;
            this.post(o, 'pr', `opened ${m.prUrl}`, null, channel.paneId);
            this.emit('pr-opened', { orchestrator: o, paneId: channel.paneId, url: m.prUrl });
          }
        }
      }
      // Drop trackers for sessions that no longer have a pane and that nobody else has read lately, to bound memory.
      // Not every tracker without a pane: Workspace agents and Workers hold theirs too (see `pruneTrackers`).
      pruneTrackers(new Set(bySession.keys()));
      for (const pane of [...opencodePanes()]) if (!bySession.has(`pane:${pane}`)) dropOpencodeTracker(pane);
      for (const pane of [...codexPanes()]) if (!bySession.has(`pane:${pane}`)) dropCodexTracker(pane);
      for (const pane of [...devinPanes()]) if (!bySession.has(`pane:${pane}`)) dropDevinTracker(pane);
    };
    const loop = () =>
      tick()
        .catch((err) => console.error('[fleet] transcript poll failed:', err.message))
        .finally(() => setTimeout(loop, config.transcriptPollMs));
    loop();
  }

  /** The Close check (`tabs/close-check.ts`): what closing this Orchestrator's tab could lose. Laya is shared with Status checks. */
  closeCheck(o: Orchestrator): Promise<CloseCheck> {
    return closeCheck(o, { content: (paneId) => this.content(paneId), laya: this.laya });
  }

  /**
   * What an agent has said: its transcript when one can be read, else its terminal. Works for Lead and Co-located
   * agents and for Workers (stamped panes), which aren't channels but which supervisors and the app read.
   */
  async content(paneId: string): Promise<ChannelContent | null> {
    // A cloud Session: its chat is its box's own transcript, read over exec, so the mirror's state doesn't matter. A slow
    // or failed read keeps the messages already read (never blank); with nothing read, the screen is the fallback below.
    const cloud = this.cloudTranscript ? await this.cloudTranscript(paneId, this.herdrAgent(paneId)?.agent_status === 'working') : null;
    if (cloud?.messages.length) {
      this.keepCloud(paneId, cloud);
      const messages = this.decorateMessages ? this.decorateMessages(paneId, cloud.messages) : cloud.messages;
      return { mode: 'transcript', sessionId: cloud.sessionId, messages };
    }
    if (cloud && cloud.status !== 'empty') stats.fallback(paneId, 'cloud-exec', null, null);
    // A cloud Session whose tab lost its box: the pane now shows this machine's shell, so serve the last screen it had
    // while attached (read-only; the Session's `cloud.link` says it is stale). Empty text when none was kept.
    // Its box's transcript had nothing (above): with no screen kept either, say it is offline (the apps show `cloud.chat.reason` first).
    if (this.cloudLink?.(paneId)) {
      const text = this.cloudLastScreen?.(paneId)?.text ?? '';
      return text ? { mode: 'terminal', text } : { mode: 'terminal', text: '', offline: true };
    }
    let ch: { kind: string; sessionId: string | null; cwd: string; paneId: string } | undefined = this.channel(paneId);
    let gone = false;
    let kept: ReturnType<typeof keptTranscript> = null;
    if (!ch) {
      const h = this.herdrAgent(paneId);
      if (h) ch = { kind: h.agent, sessionId: h.agent_session?.value ?? null, cwd: h.cwd, paneId };
      else {
        // The pane left the fleet (a finished Session): serve the conversation from where it was last read.
        kept = keptTranscript(paneId);
        if (!kept) return null;
        ch = { kind: kept.kind, sessionId: kept.sessionId, cwd: kept.cwd, paneId };
        gone = true;
      }
    }
    const tracker = this.trackerFor({ agent: ch.kind, sessionId: ch.sessionId, cwd: ch.cwd, paneId: ch.paneId });
    if (gone) {
      // The harness's own file when it is still there (fuller and newer), else what was kept; both marked offline.
      // Only the same session's: without its id, Codex, OpenCode and Devin readers take the newest one in the folder.
      const same = tracker && tracker.sessionId === kept?.sessionId ? tracker : null;
      await same?.refresh();
      if (same && same.messages.length) return { mode: 'transcript', sessionId: same.sessionId, messages: same.messages, offline: true };
      if (kept?.messages.length) return { mode: 'transcript', sessionId: kept.sessionId ?? '', messages: kept.messages, offline: true };
      return { mode: 'terminal', text: '', offline: true };
    }
    if (tracker) {
      await tracker.refresh();
      this.primed.add(tracker);
      if (TRANSCRIPT_KINDS.has(ch.kind)) keepTranscript(paneId, { kind: ch.kind, sessionId: tracker.sessionId, cwd: ch.cwd, messages: tracker.messages });
      const messages = this.decorateMessages ? this.decorateMessages(paneId, tracker.messages) : tracker.messages;
      return { mode: 'transcript', sessionId: tracker.sessionId, messages };
    }
    // No transcript yet: remember the pane anyway, so once it is gone it reads as offline rather than unknown.
    if (TRANSCRIPT_KINDS.has(ch.kind)) keepTranscript(paneId, { kind: ch.kind, sessionId: ch.sessionId, cwd: ch.cwd, messages: [] });
    return { mode: 'terminal', text: await this.screenOf(paneId, 300, ch) };
  }
}

/** When a transcript was last written: the tracker's reading, or the file's mtime before its first poll. */
/** A transcript reader, whichever harness it reads (all have the same `refresh()` / `messages` shape). */
type AnyTracker = TranscriptTracker | OpencodeTracker | CodexTracker | DevinTracker;

/** Harnesses Shephrd reads a transcript for; every one but Claude Code is tracked per pane. */
const TRANSCRIPT_KINDS = new Set(['claude', 'opencode', 'codex', 'devin']);

function transcriptWrittenAt(tracker: { lastWriteAt: number; file: string }): number {
  if (tracker.lastWriteAt) return tracker.lastWriteAt;
  try {
    return fs.statSync(tracker.file).mtimeMs;
  } catch {
    return 0;
  }
}

/**
 * A cloud Session's agent that is gone (found by `cloud/agent-live.ts`) shows as `dead`, not as the `working` or `idle`
 * herdr last heard: it is not mid-turn, so it can be closed, and nobody waits for it.
 */
export function withDeadAgents(snap: HerdrSnapshot, dead: ReadonlyMap<string, unknown> = deadAgents()): HerdrSnapshot {
  if (!dead.size) return snap;
  const mark = <T extends { pane_id: string; agent_status: AgentStatus }>(a: T): T => (dead.has(a.pane_id) ? { ...a, agent_status: 'dead' } : a);
  // A tab is dead when every agent in it is.
  const tabs = snap.tabs.map((t) => {
    const own = snap.agents.filter((a) => a.tab_id === t.tab_id);
    return own.length && own.every((a) => dead.has(a.pane_id)) ? { ...t, agent_status: 'dead' as const } : t;
  });
  return { ...snap, agents: snap.agents.map(mark), panes: snap.panes.map(mark), tabs };
}
