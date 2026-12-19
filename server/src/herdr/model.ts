import { isRunnerCode } from '@shephrd/shared';
import type { Agent, HarnessId, Orchestrator, RunnerChosenBy, SessionInfo, SpawnCount, SpawnTally, SpawnedAgent, SessionOutcome, UnattributedCount, WorkKind, Workspace } from '@shephrd/shared';
import type { RepoRef } from '../workspaces/repo-identity.ts';
import type { HerdrAgent, HerdrPane, HerdrSnapshot, HerdrTab, HerdrTokens, HerdrWorkspace, RawHerdrAgent, RawHerdrSnapshot } from './types.ts';

/** `Agent.kind` for an agent herdr has not detected yet (its tab is still starting). */
export const UNKNOWN_AGENT_KIND = 'unknown';

const basename = (p: string) => p.replace(/\/+$/, '').split('/').pop() ?? '';

/**
 * A Workspace's repo: its main checkout, the same whichever of its checkouts herdr looks at. `repo_key` is the repo's
 * common git dir (`<main checkout>/.git`) from every linked worktree; `checkout_path` is whichever checkout herdr saw
 * (a Session's worktree once the primary checkout's tab closed), so it moved the Workspace's root and name.
 */
export function mainCheckout(ws: Pick<HerdrWorkspace, 'worktree'>): string | null {
  const wt = ws.worktree;
  if (!wt) return null;
  if (wt.repo_key?.endsWith('/.git')) return wt.repo_key.slice(0, -'/.git'.length);
  return wt.is_linked_worktree ? (wt.repo_root ?? null) : (wt.checkout_path ?? null);
}

/**
 * A Workspace's name: its repo's (the main checkout's folder), unless you named the herdr workspace yourself. herdr
 * labels a workspace after a pane's folder on its own, so a label that is just one of its panes' folder names (or its
 * checkout's) is herdr's, not yours, and the repo's name wins: closing the primary checkout's tab renamed "shephrd" to a
 * Session's worktree folder ("fix-fix-mac-app-ui-lag-a523").
 */
export function workspaceName(ws: Pick<HerdrWorkspace, 'workspace_id' | 'label' | 'worktree'>, paneCwds: string[]): string {
  const main = mainCheckout(ws);
  const repo = (main ? basename(main) : '') || ws.worktree?.repo_name || '';
  const label = ws.label?.trim() ?? '';
  if (!repo) return label || ws.workspace_id;
  const automatic = new Set([...paneCwds, ws.worktree?.checkout_path ?? ''].filter(Boolean).map(basename));
  return label && !automatic.has(label) ? label : repo;
}

/** herdr's agent kind, or `UNKNOWN_AGENT_KIND` when herdr left it out or sent null or an empty string. */
export function agentKind(agent: RawHerdrAgent): string {
  return agent.agent?.trim() || UNKNOWN_AGENT_KIND;
}

/**
 * The snapshot with every agent's kind filled in (`agentKind`). herdr reports an agent with no kind while its tab
 * starts; left as is, the `state` event carried an agent with no `kind` (the Mac app skipped it as undecodable), and
 * an unnamed one made `agentHandles` throw. Every snapshot goes through here in `getSnapshot`.
 */
export function normalizeSnapshot(raw: RawHerdrSnapshot): HerdrSnapshot {
  return { ...raw, agents: (raw.agents ?? []).map((a) => ({ ...a, agent: agentKind(a) })) };
}

/**
 * The harness an agent pane runs on (`Agent.harness`), most reliable first: herdr's detected kind (what is running in
 * the pane now), the `shephrd_harness` stamp Shephrd writes when it starts the agent (`startAgent`) or reads off the
 * pane's process (`herdr/harness-detect.ts`), then the agent session herdr recorded. `unknown` when none says: the
 * apps draw a neutral glyph for it, never a guessed logo.
 */
export function harnessOf(agent: Pick<HerdrAgent, 'agent' | 'agent_session' | 'tokens'>, pane: Pick<HerdrPane, 'tokens'> | undefined): HarnessId {
  const pick = (v: string | null | undefined) => {
    const k = v?.trim().toLowerCase();
    return k && k !== UNKNOWN_AGENT_KIND ? k : null;
  };
  return pick(agent.agent) ?? pick(agent.tokens?.[HARNESS_TOKEN]) ?? pick(pane?.tokens?.[HARNESS_TOKEN]) ?? pick(agent.agent_session?.agent) ?? UNKNOWN_AGENT_KIND;
}

/** A harness's name as people write it, for reports ("Claude Code", "Codex"); other herdr kinds as they are. */
export function harnessLabel(h: HarnessId): string {
  const names: Record<string, string> = { claude: 'Claude Code', codex: 'Codex', opencode: 'OpenCode', devin: 'Devin', eve: 'eve', [UNKNOWN_AGENT_KIND]: 'harness not known yet' };
  return names[h] ?? h;
}

/** Drop the spinner / status glyphs agents prepend to their terminal title (✳ ◐ ⠋ …). */
export function cleanTitle(title: string | undefined): string {
  const t = (title ?? '').replace(/^[^\p{L}\p{N}[(#@/]+/u, '').trim();
  // A bare launch command ("codex resume 019f…", "claude --resume …") says nothing useful.
  if (/^(claude|codex|hermes|opencode|devin|droid)\b.*\b(resume|--resume|-r)\b/i.test(t)) return '';
  return t;
}

/** herdr names new tabs "1", "2", …; treat those as unnamed. */
function isDefaultLabel(label: string): boolean {
  return /^\s*\d*\s*$/.test(label);
}

/** True when a spawner stamped this agent with its Orchestrator (docs/adr/0001). */
export function hasParentStamp(agent: HerdrAgent, pane: HerdrPane | undefined): boolean {
  return !!(agent.tokens?.fleet_parent || pane?.tokens?.fleet_parent);
}

/** The Parent stamp on an agent: the spawner's pane and the role. A stamp with no role counts as `task`. */
export function parentStamp(agent: HerdrAgent, pane: HerdrPane | undefined): { parentPaneId: string; role: 'planner' | 'task' } | null {
  const parentPaneId = agent.tokens?.fleet_parent || pane?.tokens?.fleet_parent;
  if (!parentPaneId) return null;
  const role = agent.tokens?.fleet_role || pane?.tokens?.fleet_role;
  return { parentPaneId, role: role === 'planner' ? 'planner' : 'task' };
}

function emptyTally(): SpawnTally {
  return { total: 0, working: 0, blocked: 0 };
}

export function emptySpawnCount(): SpawnCount {
  return { planners: { ...emptyTally(), inProcess: 0 }, tasks: emptyTally() };
}

/**
 * The Planner declaration on a Lead agent: `fleet_planners=<n>` on the agent or its pane, set by
 * fleet-planner while it runs planners in-process (docs/adr/0001). 0 when absent; a value that is
 * not a whole non-negative number is ignored.
 */
export function plannerDeclaration(agent: HerdrAgent, pane: HerdrPane | undefined): number {
  const raw = (agent.tokens?.fleet_planners || pane?.tokens?.fleet_planners || '').trim();
  const n = /^\d+$/.test(raw) ? Number(raw) : 0;
  return Number.isSafeInteger(n) ? n : 0;
}

/**
 * Spawn count per tab id. Each stamped agent is counted on the tab that holds its `fleet_parent` pane,
 * looked up across every workspace (a Task agent usually lives in a Worktree workspace). Agents whose
 * parent pane is gone are unattributed and counted nowhere. `done` is herdr's idle-but-unseen state, so it
 * counts like `idle` (in `total` only); skipping it would make the count change when a tab is focused.
 */
export function spawnCountsByTab(snap: HerdrSnapshot, spawnedOut?: Map<string, SpawnedAgent[]>): Map<string, SpawnCount> {
  const paneById = new Map(snap.panes.map((p) => [p.pane_id, p]));
  const tabById = new Map(snap.tabs.map((t) => [t.tab_id, t]));
  const counts = new Map<string, SpawnCount>();
  for (const agent of snap.agents) {
    const stamp = parentStamp(agent, paneById.get(agent.pane_id));
    if (!stamp) continue;
    const parentTab = paneById.get(stamp.parentPaneId)?.tab_id;
    if (!parentTab) continue;
    const count = counts.get(parentTab) ?? emptySpawnCount();
    const tally = stamp.role === 'planner' ? count.planners : count.tasks;
    tally.total++;
    if (agent.agent_status === 'working') tally.working++;
    if (agent.agent_status === 'blocked') tally.blocked++;
    counts.set(parentTab, count);
    if (spawnedOut) {
      const list = spawnedOut.get(parentTab) ?? [];
      const t = paneById.get(agent.pane_id)?.tokens ?? {};
      const box = t[RUNNER_TOKEN] === 'cloud' ? t[BOX_TOKEN] : undefined;
      const tabLabel = tabById.get(agent.tab_id)?.label ?? '';
      const title = isDefaultLabel(tabLabel) ? '' : tabLabel.trim();
      list.push({
        ...(title ? { title: title.slice(0, 120) } : {}),
        ...(t[TODO_TOKEN] ? { todoId: t[TODO_TOKEN].slice(0, 64) } : {}),
        runner: box ? 'cloud' : 'local',
        ...(box ? { box } : {}),
        ...(t[RUNNER_NOTE_TOKEN] ? { note: t[RUNNER_NOTE_TOKEN].slice(0, 300) } : {}),
        ...(chosenByStamp(t[RUNNER_BY_TOKEN]) ? { chosenBy: chosenByStamp(t[RUNNER_BY_TOKEN])! } : {}),
        paneId: agent.pane_id,
        workspaceId: agent.workspace_id,
        kind: agent.agent,
        harness: harnessOf(agent, paneById.get(agent.pane_id)),
        role: stamp.role,
        status: agent.agent_status,
        topic: cleanTitle(agent.terminal_title_stripped),
      });
      spawnedOut.set(parentTab, list);
    }
  }
  return counts;
}

export function emptyUnattributedCount(): UnattributedCount {
  return { unstamped: emptyTally(), parentGone: emptyTally() };
}

/** What Unattributed agents are matched on: the repo, or the workspace itself when herdr has no repo info. */
function unattributedKey(ws: HerdrWorkspace, repoOf?: RepoRefs): string {
  return repoOf?.get(ws.workspace_id)?.key ?? ws.worktree?.repo_key ?? `workspace:${ws.workspace_id}`;
}

/** herdr workspace id → the repo its panes are in (`workspaces/repo-identity.ts` `repoRef`), resolved by Fleet before building. */
export type RepoRefs = ReadonlyMap<string, RepoRef>;

/**
 * `ws` as it stands for naming and rooting: a herdr workspace with no `worktree` info (its first pane is in a subfolder
 * of a repo, so herdr sees no repo) gets the repo's main checkout from `repoOf`, as if herdr had reported it.
 */
function withRepoRoot(ws: HerdrWorkspace, repoOf?: RepoRefs): HerdrWorkspace {
  const root = repoOf?.get(ws.workspace_id)?.root;
  if (ws.worktree || !root) return ws;
  return { ...ws, worktree: { checkout_path: root, is_linked_worktree: false, repo_key: `${root}/.git`, repo_name: basename(root), repo_root: root } };
}

/**
 * Unattributed agents per repo key (see `unattributedKey`), in two kinds kept apart:
 * - `unstamped`: an agent in a Worktree workspace with no Parent stamp;
 * - `parentGone`: a stamped agent, in any workspace, whose `fleet_parent` pane no longer exists.
 * Neither kind is ever added to an Orchestrator's Spawn count. Tallies follow `spawnCountsByTab`.
 */
export function unattributedByRepo(snap: HerdrSnapshot, repoOf?: RepoRefs): Map<string, UnattributedCount> {
  const paneById = new Map(snap.panes.map((p) => [p.pane_id, p]));
  const wsById = new Map(snap.workspaces.map((w) => [w.workspace_id, w]));
  const counts = new Map<string, UnattributedCount>();
  const sessions = new Set(snap.workspaces.filter((w) => w.worktree?.is_linked_worktree && sessionParent(snap, w.workspace_id)).map((w) => w.workspace_id));
  for (const agent of snap.agents) {
    const ws = wsById.get(agent.workspace_id);
    if (!ws) continue;
    const stamp = parentStamp(agent, paneById.get(agent.pane_id));
    let kind: keyof UnattributedCount;
    if (!stamp) {
      if (!ws.worktree?.is_linked_worktree) continue;
      // A Session the Workspace agent spawned is shown under its parent Workspace, not unattributed.
      if (sessions.has(ws.workspace_id)) continue;
      kind = 'unstamped';
    } else {
      if (paneById.has(stamp.parentPaneId)) continue;
      kind = 'parentGone';
    }
    const key = unattributedKey(ws, repoOf);
    const count = counts.get(key) ?? emptyUnattributedCount();
    const tally = count[kind];
    tally.total++;
    if (agent.agent_status === 'working') tally.working++;
    if (agent.agent_status === 'blocked') tally.blocked++;
    counts.set(key, count);
  }
  return counts;
}

/** Characters allowed in an `@handle`; everything else in a herdr agent name becomes `-`. */
function toHandle(name: string): string {
  return name.trim().replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * `@handle` for each agent of one tab, in the order given (leftmost first). An agent's herdr name
 * wins when set; otherwise it is its kind, numbered (`claude-2`) when the tab holds several of that
 * kind. Handles are unique within the tab, compared case-insensitively.
 */
export function agentHandles(agents: HerdrAgent[]): string[] {
  const kindTotal = new Map<string, number>();
  for (const a of agents) if (!toHandle(a.name ?? '')) kindTotal.set(a.agent, (kindTotal.get(a.agent) ?? 0) + 1);
  const kindSeen = new Map<string, number>();
  const taken = new Set<string>();
  return agents.map((a) => {
    let base = toHandle(a.name ?? '');
    if (!base) {
      const n = (kindSeen.get(a.agent) ?? 0) + 1;
      kindSeen.set(a.agent, n);
      base = toHandle(a.agent) || 'agent';
      if ((kindTotal.get(a.agent) ?? 0) > 1 && n > 1) base = `${base}-${n}`;
    }
    let handle = base;
    for (let k = 2; taken.has(handle.toLowerCase()); k++) handle = `${base}-${k}`;
    taken.add(handle.toLowerCase());
    return handle;
  });
}

/**
 * Left-to-right, then top-to-bottom position of every laid-out pane, from `layouts[]`.
 * Pane-id order says nothing about where a pane sits, so it is never used for this.
 */
function panePositions(snap: HerdrSnapshot): Map<string, { x: number; y: number }> {
  const pos = new Map<string, { x: number; y: number }>();
  for (const layout of snap.layouts ?? []) {
    for (const p of layout.panes) pos.set(p.pane_id, { x: p.rect.x, y: p.rect.y });
  }
  return pos;
}

/**
 * Turn a herdr snapshot into Workspaces of Orchestrators.
 *
 * - One Workspace per herdr workspace, except Worktree workspaces (`worktree.is_linked_worktree`).
 *   Workspaces with no worktree info (plain directories) are still Workspaces.
 * - One Orchestrator per tab that holds at least one agent without a Parent stamp. Its Lead agent
 *   is the leftmost such agent by pane layout; stamped (Spawned) agents are never channels.
 * - Stamped agents are counted on the Orchestrator of their parent pane's tab (`spawnCount`), and a
 *   blocked one sets that Orchestrator's `needsYou`.
 * - The Lead agent's Planner declaration adds in-process planners to `spawnCount.planners` (`inProcess`,
 *   and `total`). They are summed with stamped planners: a planner is counted one way or the other, never both.
 * - Unattributed agents are counted on every Workspace of their repo (`unattributed`), never on an
 *   Orchestrator.
 *
 * `lastActivity` lets the caller supply its own activity clock per pane.
 */
/** The harness Shephrd started in a pane (`startAgent`), or read off its foreground process (`harness-detect.ts`). */
export const HARNESS_TOKEN = 'shephrd_harness';
/** Tokens Shephrd stamps on a spawned Session's first pane: its parent Workspace and the ledger request it serves. */
export const PARENT_TOKEN = 'shephrd_parent';
export const REQUEST_TOKEN = 'shephrd_request';
/** A tab Session's branch (null in a repo with no commits, where it runs in the primary checkout) and its kind. */
export const BRANCH_TOKEN = 'shephrd_branch';
export const KIND_TOKEN = 'shephrd_kind';
/** What a tab Session ends in (`SessionOutcome`: pr, plan, ops, answer). Absent on Sessions from before outcomes (pr). */
export const OUTCOME_TOKEN = 'shephrd_outcome';
/** A cloud Session (`server/src/cloud/`): `shephrd_runner=cloud` and the box it runs on. */
export const RUNNER_TOKEN = 'shephrd_runner';
export const BOX_TOKEN = 'shephrd_box';
/** Why a Worker runs locally although Instabox is the default (`cloud/worker-runner.ts`); stamped with `shephrd_runner=local`. */
export const RUNNER_NOTE_TOKEN = 'shephrd_runner_note';
/** Why a Session/Worker runs where it does (one line) and who decided (`RunnerChosenBy`); `cloud/default-runner.ts`. */
export const RUNNER_REASON_TOKEN = 'shephrd_runner_reason';
export const RUNNER_BY_TOKEN = 'shephrd_runner_by';
export const RUNNER_CODE_TOKEN = 'shephrd_runner_code';
/** A Session's name in 2–4 words (`store/session-records.ts`). */
export const SHORT_NAME_TOKEN = 'shephrd_short_name';
/** The plan todo a Worker works on (`spawn_worker {todoId}`); read into `SpawnedAgent.todoId`. */
export const TODO_TOKEN = 'shephrd_todo';

/**
 * Ideas (server/src/ideas/): the hidden `Ideas` herdr workspace is marked by `shephrd_role=ideas` on its panes, and each
 * idea's planning agent pane also carries `shephrd_idea=<idea id>`. That workspace is not a Workspace: Fleet keeps it
 * out of `FleetState.workspaces` (its agents' chats are still readable by pane id).
 */
export const ROLE_TOKEN = 'shephrd_role';
export const IDEAS_ROLE = 'ideas';
export const IDEA_TOKEN = 'shephrd_idea';

/** The herdr workspaces that are Shephrd's `Ideas` workspace (normally one): any pane or agent in it is marked. */
export function ideasWorkspaceIds(snap: Pick<HerdrSnapshot, 'panes' | 'agents'>): Set<string> {
  const out = new Set<string>();
  const marked = (t: HerdrTokens | null | undefined) => t?.[ROLE_TOKEN] === IDEAS_ROLE || !!t?.[IDEA_TOKEN];
  for (const p of snap.panes) if (marked(p.tokens)) out.add(p.workspace_id);
  for (const a of snap.agents) if (marked(a.tokens)) out.add(a.workspace_id);
  return out;
}

/** Each idea's live planning agent pane, by idea id (the first agent pane stamped `shephrd_idea`). */
export function ideaAgentPanes(snap: Pick<HerdrSnapshot, 'panes' | 'agents'>): Map<string, string> {
  const out = new Map<string, string>();
  const tokensOf = new Map(snap.panes.map((p) => [p.pane_id, p.tokens ?? {}]));
  for (const a of snap.agents) {
    const id = a.tokens?.[IDEA_TOKEN] ?? tokensOf.get(a.pane_id)?.[IDEA_TOKEN];
    if (id && !out.has(id)) out.set(id, a.pane_id);
  }
  return out;
}

const chosenByStamp = (v: string | undefined): RunnerChosenBy | null =>
  v === 'workspace-agent' || v === 'workspace-default' || v === 'server-fallback' || v === 'global-default' || v === 'user' ? v : null;
const workKind = (v: string | undefined): WorkKind | null => (v === 'feature' || v === 'bug' ? v : null);
const outcomeStamp = (v: string | undefined): SessionOutcome | null => (v === 'pr' || v === 'plan' || v === 'ops' || v === 'answer' ? v : null);

/** The runner stamps of a Project tab that is not a Session (`start_project` local), or null when it has none. */
function placementOf(lead: HerdrAgent, pane: HerdrPane | undefined): NonNullable<Orchestrator['placement']> | null {
  const t = { ...(pane?.tokens ?? {}), ...(lead.tokens ?? {}) } as Record<string, string | undefined>;
  const by = chosenByStamp(t[RUNNER_BY_TOKEN]);
  const code = isRunnerCode(t[RUNNER_CODE_TOKEN]) ? t[RUNNER_CODE_TOKEN] : null;
  if (!t[RUNNER_REASON_TOKEN] && !by && !code) return null;
  return { ...(t[RUNNER_REASON_TOKEN] ? { runnerReason: t[RUNNER_REASON_TOKEN].slice(0, 300) } : {}), ...(by ? { runnerBy: by } : {}), ...(code ? { runnerCode: code } : {}) };
}

/**
 * A tab Session: a tab in a Workspace whose Lead pane is stamped `shephrd_parent` with that same Workspace. Its Claude
 * Code runs in the Session's worktree (the pane's cwd).
 */
function tabSession(workspaceId: string, lead: HerdrAgent, pane: HerdrPane | undefined): SessionInfo | null {
  const t = { ...(pane?.tokens ?? {}), ...(lead.tokens ?? {}) } as Record<string, string | undefined>;
  if (t[PARENT_TOKEN] !== workspaceId) return null;
  const cloud = t[RUNNER_TOKEN] === 'cloud' && t[BOX_TOKEN] ? { box: t[BOX_TOKEN], provider: 'instabox' as const } : undefined;
  return { herdrWorkspaceId: workspaceId, branch: t[BRANCH_TOKEN] || null, path: lead.cwd ?? pane?.cwd ?? '', requestId: t[REQUEST_TOKEN] ?? null, inTab: true, kind: workKind(t[KIND_TOKEN]), outcome: outcomeStamp(t[OUTCOME_TOKEN]), ...(t[SHORT_NAME_TOKEN] ? { shortName: t[SHORT_NAME_TOKEN].slice(0, 40) } : {}), ...(cloud ? { cloud } : {}), ...(t[RUNNER_REASON_TOKEN] ? { runnerReason: t[RUNNER_REASON_TOKEN].slice(0, 300) } : {}), ...(chosenByStamp(t[RUNNER_BY_TOKEN]) ? { runnerBy: chosenByStamp(t[RUNNER_BY_TOKEN])! } : {}), ...(isRunnerCode(t[RUNNER_CODE_TOKEN]) ? { runnerCode: t[RUNNER_CODE_TOKEN] } : {}) };
}

/**
 * The parent Workspace id of a herdr workspace that is a Session the Workspace agent spawned (a linked worktree whose
 * panes carry `shephrd_parent`), or null.
 */
export function sessionParent(snap: HerdrSnapshot, workspaceId: string): { parent: string; requestId: string | null; kind: WorkKind | null } | null {
  for (const p of snap.panes) {
    if (p.workspace_id !== workspaceId) continue;
    const parent = p.tokens?.[PARENT_TOKEN];
    // A stamp naming its own workspace is a tab Session inside it (tabSession), not a worktree workspace Session.
    if (parent && parent !== workspaceId) return { parent, requestId: p.tokens?.[REQUEST_TOKEN] ?? null, kind: workKind(p.tokens?.[KIND_TOKEN]) };
  }
  for (const a of snap.agents) {
    if (a.workspace_id !== workspaceId) continue;
    const parent = a.tokens?.[PARENT_TOKEN];
    if (parent && parent !== workspaceId) return { parent, requestId: a.tokens?.[REQUEST_TOKEN] ?? null, kind: workKind(a.tokens?.[KIND_TOKEN]) };
  }
  return null;
}

/** The token Shephrd stamps on the Workspace agent's pane (`herdr pane token set <pane> shephrd_level=workspace`). */
export const LEVEL_TOKEN = 'shephrd_level';
/** The label Shephrd gives the Workspace agent's tab; a tab labelled this way counts even without the token. */
export const WORKSPACE_AGENT_LABEL = 'Workspace agent';

/**
 * Whether a tab's Lead agent is its Workspace's Workspace agent (the namespace-level supervisor): its agent or pane
 * carries `tokens.shephrd_level=workspace`, or the tab is labelled `Workspace agent`.
 */
export function isWorkspaceAgent(lead: HerdrAgent, pane: HerdrPane | undefined, tab: HerdrTab): boolean {
  const level = lead.tokens?.[LEVEL_TOKEN] ?? pane?.tokens?.[LEVEL_TOKEN];
  if (level) return level === 'workspace';
  return tab.label.trim().toLowerCase() === WORKSPACE_AGENT_LABEL.toLowerCase();
}

export function buildWorkspaces(
  snap: HerdrSnapshot,
  lastActivity: (agent: HerdrAgent) => number,
  hasTranscript: (agent: HerdrAgent) => boolean,
  repoOf?: RepoRefs,
): Workspace[] {
  const paneById = new Map(snap.panes.map((p) => [p.pane_id, p]));
  const pos = panePositions(snap);
  const where = (paneId: string) => pos.get(paneId) ?? { x: Infinity, y: Infinity };
  const spawnedByTab = new Map<string, SpawnedAgent[]>();
  const spawnCounts = spawnCountsByTab(snap, spawnedByTab);
  const unattributed = unattributedByRepo(snap, repoOf);

  // Unstamped agents per tab, leftmost first. Panes missing from the layout sort last, in snapshot order.
  const agentsByTab = new Map<string, HerdrAgent[]>();
  for (const agent of snap.agents) {
    if (hasParentStamp(agent, paneById.get(agent.pane_id))) continue;
    const list = agentsByTab.get(agent.tab_id) ?? [];
    list.push(agent);
    agentsByTab.set(agent.tab_id, list);
  }
  for (const list of agentsByTab.values()) {
    list.sort((a, b) => {
      const pa = where(a.pane_id);
      const pb = where(b.pane_id);
      return pa.x - pb.x || pa.y - pb.y;
    });
  }

  const tabsByWorkspace = new Map<string, HerdrTab[]>();
  for (const tab of snap.tabs) {
    const list = tabsByWorkspace.get(tab.workspace_id) ?? [];
    list.push(tab);
    tabsByWorkspace.set(tab.workspace_id, list);
  }

  const built = snap.workspaces
    .filter((ws) => !ws.worktree?.is_linked_worktree || sessionParent(snap, ws.workspace_id))
    .sort((a, b) => a.number - b.number)
    .map((ws): Workspace => {
      const orchestrators: Orchestrator[] = [];
      const tabs = (tabsByWorkspace.get(ws.workspace_id) ?? []).sort((a, b) => a.number - b.number);
      for (const tab of tabs) {
        const herdrAgents = agentsByTab.get(tab.tab_id);
        if (!herdrAgents?.length) continue;
        const lead = herdrAgents[0]!;
        const leadTopic = cleanTitle(lead.terminal_title_stripped);
        const tabLabel = isDefaultLabel(tab.label) ? '' : tab.label.trim();
        const name = tabLabel || leadTopic || lead.agent;

        const handles = agentHandles(herdrAgents);
        const agents = herdrAgents.map((a, i): Agent => {
          const topic = cleanTitle(a.terminal_title_stripped);
          return {
            paneId: a.pane_id,
            tabId: a.tab_id,
            workspaceId: a.workspace_id,
            kind: a.agent,
            harness: harnessOf(a, paneById.get(a.pane_id)),
            // Several agents in one tab need distinguishable names.
            name: herdrAgents.length > 1 && topic !== name ? `${name} / ${topic || a.agent}` : name,
            topic,
            status: a.agent_status,
            cwd: a.cwd,
            sessionId: a.agent_session?.value ?? null,
            hasTranscript: hasTranscript(a),
            lastActivityAt: lastActivity(a),
            handle: handles[i]!,
          };
        });

        const spawnCount = spawnCounts.get(tab.tab_id) ?? emptySpawnCount();
        const declared = plannerDeclaration(lead, paneById.get(lead.pane_id));
        spawnCount.planners.inProcess = declared;
        spawnCount.planners.total += declared;
        const session = tabSession(ws.workspace_id, lead, paneById.get(lead.pane_id));
        orchestrators.push({
          id: tab.tab_id,
          workspaceId: ws.workspace_id,
          name,
          leadPaneId: lead.pane_id,
          harness: agents[0]!.harness,
          agents,
          status: agents[0]!.status,
          lastActivityAt: Math.max(...agents.map((a) => a.lastActivityAt)),
          spawnCount,
          spawned: spawnedByTab.get(tab.tab_id) ?? [],
          needsYou: agents[0]!.status === 'blocked' || spawnCount.planners.blocked > 0 || spawnCount.tasks.blocked > 0,
          level: isWorkspaceAgent(lead, paneById.get(lead.pane_id), tab) ? 'workspace' : 'project',
          ...(session ? { session } : {}),
          ...(!session && placementOf(lead, paneById.get(lead.pane_id)) ? { placement: placementOf(lead, paneById.get(lead.pane_id))! } : {}),
          // Filled from the plan store by Fleet after the snapshot is built.
          plan: null,
        });
      }
      // The Workspace agent is always the first tab, whatever its herdr position; only the first one found counts.
      const wsAgentIdx = orchestrators.findIndex((o) => o.level === 'workspace');
      for (const o of orchestrators) if (o.level === 'workspace' && o !== orchestrators[wsAgentIdx]) o.level = 'project';
      if (wsAgentIdx > 0) orchestrators.unshift(...orchestrators.splice(wsAgentIdx, 1));
      const firstPane = snap.panes.find((p) => p.workspace_id === ws.workspace_id);
      const cwds = snap.panes.filter((p) => p.workspace_id === ws.workspace_id).map((p) => p.cwd);
      const rooted = withRepoRoot(ws, repoOf);
      return {
        id: ws.workspace_id,
        name: workspaceName(rooted, cwds),
        root: mainCheckout(rooted) ?? firstPane?.cwd ?? null,
        orchestrators,
        workspaceAgentId: wsAgentIdx >= 0 ? orchestrators[0]!.id : null,
        unattributed: unattributed.get(unattributedKey(ws, repoOf)) ?? emptyUnattributedCount(),
        // Filled by Fleet from the server-run Workspace agent.
        workspaceAgent: { workspaceId: ws.workspace_id, harness: 'claude', sessionId: null, status: 'off', approval: null, queued: 0, queue: [], error: null, lastActivityAt: 0 },
        closedSessions: [],
        agentSessions: [],
        // Filled by Fleet's `scheduled` hook (reminders and routines).
        scheduled: { reminders: [], routines: [], finishedReminders: [], finishedRoutines: [] },
      };
    });

  // Sessions: a stamped worktree workspace becomes Projects of its parent Workspace, after the parent's own tabs.
  const byId = new Map(built.map((w) => [w.id, w]));
  const out: Workspace[] = [];
  for (const ws of built) {
    const info = sessionParent(snap, ws.id);
    const raw = snap.workspaces.find((w) => w.workspace_id === ws.id);
    if (!info || !raw?.worktree?.is_linked_worktree) {
      out.push(ws);
      continue;
    }
    const parent = byId.get(info.parent);
    if (!parent || sessionParent(snap, parent.id)) continue; // parent gone: the audit reports these agents
    for (const o of ws.orchestrators) {
      o.workspaceId = parent.id;
      for (const a of o.agents) a.workspaceId = parent.id;
      o.level = 'project';
      o.session = { herdrWorkspaceId: ws.id, branch: raw.worktree.checkout_path ? branchOf(raw.label, raw.worktree.checkout_path) : null, path: raw.worktree.checkout_path, requestId: info.requestId, kind: info.kind };
      parent.orchestrators.push(o);
    }
  }
  return repoOf ? mergeByRepo(out, snap, repoOf) : out;
}

/**
 * One Workspace per repo: herdr workspaces whose panes are in the same repo (same `RepoRef.key`) become one Workspace,
 * however herdr sees them (a pane in a subfolder, a linked worktree, the main checkout). The kept one is the one with
 * the Workspace agent, else one with a pane at the repo's root, else the lowest herdr number; its id is the Workspace id.
 * The others' Orchestrators move under it (after its own, ids and `workspaceId` rewritten), and a second Workspace agent
 * tab becomes a Project.
 */
function mergeByRepo(workspaces: Workspace[], snap: HerdrSnapshot, repoOf: RepoRefs): Workspace[] {
  const groups = new Map<string, Workspace[]>();
  for (const w of workspaces) {
    const key = repoOf.get(w.id)?.key;
    if (key) groups.set(key, [...(groups.get(key) ?? []), w]);
  }
  const dropped = new Set<Workspace>();
  for (const members of groups.values()) {
    if (members.length < 2) continue;
    const root = repoOf.get(members[0]!.id)?.root;
    const atRoot = (w: Workspace) => !!root && snap.panes.some((p) => p.workspace_id === w.id && p.cwd === root);
    const keep = members.find((w) => w.workspaceAgentId) ?? members.find(atRoot) ?? members[0]!;
    for (const w of members) {
      if (w === keep) continue;
      for (const o of w.orchestrators) {
        o.workspaceId = keep.id;
        for (const a of o.agents) a.workspaceId = keep.id;
        if (o.level === 'workspace') o.level = 'project';
        keep.orchestrators.push(o);
      }
      dropped.add(w);
    }
  }
  return workspaces.filter((w) => !dropped.has(w));
}

/** A Session's branch: Shephrd labels its workspace with the branch (`shephrd/<slug>`); else the checkout folder's name. */
function branchOf(label: string, checkout: string): string {
  return /^shephrd\//.test(label) ? label : (checkout.split('/').pop() ?? label);
}
