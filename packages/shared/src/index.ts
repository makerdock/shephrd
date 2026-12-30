// Types shared between the Express server and the React PWA.
// Everything here is type-only so both sides can `import type` it with no runtime cost.
// The one exception is `REVIVE_REQUEST`, the Revive request's verbatim text, which the web's Revive panel and
// the PA's Revive request tool both send.

export { REVIVE_REQUEST } from './revive.ts';
export { OPS_STEP_DECISIONS, OUTCOME_DECISION_KINDS, OUTCOME_DECISIONS, SESSION_OUTCOMES, sessionOutcome } from './outcomes.ts';
export { ARTIFACT_DECISION_LIMITS } from './artifacts.ts';
export { OUTBOX_PROTOCOL_VERSION } from './cloud.ts';
export { QUEUED_TEXT_MAX, QUEUE_LIST_MAX } from './shephrd.ts';
export type { CloudCall, CloudReply, SpawnWorkerResult } from './cloud.ts';
export type * from './shephrd.ts';
export type * from './devlog.ts';
export type * from './terminal.ts';
export type * from './takeover.ts';
export type * from './playbook.ts';
export type * from './rich-ui.ts';
export type * from './lan.ts';
export type * from './keys.ts';
export type * from './server.ts';
export type * from './workspaces.ts';
export type * from './github.ts';
export type * from './pull-requests.ts';
export type * from './artifacts.ts';
export * from './canvases.ts';
export * from './canvas-ops.ts';
export type * from './public-host.ts';
export type * from './composio.ts';
export type * from './instabox.ts';
export type * from './setup.ts';
export type * from './credits.ts';
export type * from './release.ts';
export type * from './update.ts';
export type * from './orchestrator-model.ts';
export type * from './orchestrator-harness.ts';
export * from './agent-config.ts';
export type * from './capabilities.ts';
export type * from './skills.ts';
export type * from './agent-instructions.ts';
export type * from './ideas.ts';
export type * from './actionItems.ts';
export type * from './slack.ts';
export type * from './system.ts';
export type * from './migration.ts';
export type * from './phone-settings.ts';
export type * from './supervisor.ts';
export { SUPERVISOR_ID, SUPERVISOR_PANE_ID, SUPERVISOR_DEFAULT_SETTINGS } from './supervisor.ts';
export type * from './prodwatch.ts';
export { PRODWATCH_DEFAULT_SETTINGS } from './prodwatch.ts';
export type * from './machines.ts';
export { NEEDS } from './machines.ts';
import type { RichSegment } from './rich-ui.ts';
import type { Idea } from './ideas.ts';
import type { CapabilitiesEvent } from './capabilities.ts';
import type { SkillsEvent } from './skills.ts';
import type { ServerLifecycleEvent } from './update.ts';
import type { AgentLevel, AgentSessionRow, ClosedSession, ExecutionInfo, ListItemFields, MessageDecision, PendingPrompt, ProjectPlan, ScheduledItems, SessionInfo, RunnerChosenBy, RunnerPin, SessionPhase, SessionRunner, SessionTodo, ShephrdEvent, WorkspaceAgentState } from './shephrd.ts';

/**
 * `dead`: the agent's process is gone though its pane (and, for a cloud Session, its box) is still there. Shephrd sets it
 * (cloud Sessions today); herdr never reports it.
 */
export type AgentStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown' | 'dead';

/**
 * Which harness an agent runs on, for the harness mark beside its name. The known ones are `claude` (Claude Code),
 * `codex`, `opencode`, `devin` and `eve`; any other herdr agent kind (`gemini`, `droid`, …) passes through as is, and
 * `unknown` means nothing said. Clients draw a neutral glyph for anything they don't know, never a wrong logo.
 */
export type HarnessId = 'claude' | 'codex' | 'opencode' | 'devin' | 'eve' | 'unknown' | (string & {});

/** One coding agent living in a herdr pane, with no Parent stamp. */
export interface Agent {
  /** herdr pane id, e.g. `wH:pWW`. Stable for the life of the pane. */
  paneId: string;
  tabId: string;
  workspaceId: string;
  /**
   * Agent kind reported by herdr: claude, codex, opencode, ... Always present: `unknown` while herdr has not
   * detected the agent yet (a tab that is still starting), never absent or null.
   */
  kind: string;
  /**
   * The harness the agent runs on, for the apps' harness mark (`HarnessId`). Unlike `kind` it is known from the moment
   * Shephrd starts the agent (the `shephrd_harness` stamp), before herdr has detected it, and for a tab Shephrd didn't
   * start it falls back to herdr's session info and then the pane's foreground process. `unknown` when none says.
   */
  harness: HarnessId;
  /** Display name (the Orchestrator's name, suffixed with the topic when the tab has several agents). */
  name: string;
  /** Live terminal title with spinner glyphs stripped; usually the agent's own session title. */
  topic: string;
  status: AgentStatus;
  cwd: string;
  /** Agent session id reported by herdr (Claude session UUID for claude agents). */
  sessionId: string | null;
  /** True when the server can read a structured transcript for this agent. */
  hasTranscript: boolean;
  /** ms epoch of the last observed activity (status change or transcript write). */
  lastActivityAt: number;
  /**
   * What you type after `@` to address this agent in its Orchestrator's channel, unique within the tab:
   * the herdr agent name when set, otherwise `<kind>` or `<kind>-<n>` in leftmost order.
   */
  handle: string;
}

/**
 * A tab in a Workspace that holds at least one agent without a Parent stamp; one chat channel.
 * Tabs with no such agent are not Orchestrators.
 */
/** A live Spawned agent: a pane whose Parent stamp names this Orchestrator's tab. */
export interface SpawnedAgent {
  paneId: string;
  workspaceId: string;
  /** As `Agent.kind`: `unknown` until herdr has detected the agent. */
  kind: string;
  /** As `Agent.harness`. */
  harness: HarnessId;
  role: 'planner' | 'task';
  status: AgentStatus;
  topic: string;
  /** Where it runs: `cloud` is an Instabox box (`box`), `local` a worktree on this machine. */
  runner: SessionRunner;
  box?: string;
  /** Why a Worker runs locally although Instabox is the default (`shephrd_runner_note` stamp). */
  note?: string;
  /** Who chose its runner (`shephrd_runner_by` stamp); absent on Workers from before M7. */
  chosenBy?: RunnerChosenBy;
  /** Its tab's label (the title it was spawned with), when herdr has a real one; absent for a default "1", "2" label. */
  title?: string;
  /**
   * The plan todo it works on (`spawn_worker {todoId}`, stamped `shephrd_todo`). The server's live plan overlay
   * (`server/src/store/plan-live.ts`) uses it to show the todo running and owned by this Worker.
   */
  todoId?: string;
}

export interface Orchestrator extends ListItemFields {
  /** herdr tab id, e.g. `wH:t85`. The channel id. */
  id: string;
  workspaceId: string;
  /** Channel name: the tab label, falling back to the Lead agent's topic or kind. */
  name: string;
  /** Pane of the Lead agent: the leftmost unstamped agent in the tab. Messages go here. */
  leadPaneId: string;
  /** The Lead agent's `harness`: what the tab list, the Session header and the phone draw the harness mark from. */
  harness: HarnessId;
  /**
   * Every unstamped agent in the tab, leftmost first by pane layout. `agents[0]` is the Lead agent;
   * the rest are Co-located agents.
   */
  agents: Agent[];
  /** The Lead agent's status. */
  status: AgentStatus;
  /** Latest activity across `agents`. */
  lastActivityAt: number;
  /** Live Spawned agents stamped with a pane in this tab (docs/adr/0001). */
  spawnCount: SpawnCount;
  /** The live Spawned agents behind `spawnCount`, one per stamped pane (in-process planners have no pane). */
  spawned: SpawnedAgent[];
  /**
   * The Lead agent is blocked, or any Spawned agent is. The one field the sidebar, the rail badge
   * and Status checks read for "needs you".
   */
  needsYou: boolean;
  /** The latest Status check's Verdict; absent until the first check of this Orchestrator has run. */
  verdict?: Verdict;
  /**
   * `workspace` for the Workspace agent's tab (its Lead pane carries `tokens.shephrd_level=workspace`),
   * `project` for every other tab.
   */
  level: Exclude<AgentLevel, 'worker'>;
  /** The latest plan its Lead agent reported through `report_plan`; null before the first report. */
  plan: ProjectPlan | null;
  /** The Session's living todo list (`todo_*` tools), oldest first; absent or empty before the first item. */
  todos?: SessionTodo[];
  /** Where it and its Workers run (Instabox box, local, NoMac): drawn beside the harness mark in the Session tab. */
  execution?: ExecutionInfo;
  /** Set when this Project is a Session the Workspace agent spawned in its own worktree workspace. */
  session?: SessionInfo;
  /** Why a Project that is not a Session (a local tab from `start_project`) runs where it does; read by `execution`. */
  placement?: Pick<SessionInfo, 'runnerReason' | 'runnerBy' | 'runnerCode'>;
  /**
   * Whose turn it is (workspace-agent/phase.ts): `needs-you` (blocked), `working`, `handed-off` (you or the Workspace
   * agent sent it something and it hasn't finished since), `ready-for-review` (finished with an open PR) or `idle`.
   * "Needs you" shows a Project's finished/PR cards only in `ready-for-review` and `idle`.
   */
  phase?: SessionPhase;
  /**
   * The AskUserQuestion or permission prompt its Lead (or a Worker) is waiting on, captured by the plugin's hooks; absent
   * or null when none. Its own Needs-you card and the inline block in its chat answer it (`POST /api/prompts/:id/answer`).
   */
  pendingPrompt?: PendingPrompt | null;
}

// ---- Status checks ------------------------------------------------------------

/** The five Verdicts of a Status check (CONTEXT.md). */
export type VerdictName = 'progressing' | 'needs-you' | 'stalled' | 'run-done' | 'resting';

/** What decided a Verdict: Laya's answer, or a hard fact from herdr that overrules it. */
export type VerdictSource = 'laya' | 'fact';

/** Laya's raw answers for one Status check, before any fact is applied. */
export interface LayaAnswer {
  verdict: VerdictName;
  /** Probability per Verdict, summing to 1. */
  probabilities: Record<VerdictName, number>;
  /** P(the Lead agent's last message asks the user a question or for a decision). */
  asksYou: number;
}

/** The result of one Status check of one Orchestrator. */
export interface Verdict {
  /** Id of the logged check; a correction refers to it. */
  checkId: string;
  orchestratorId: string;
  verdict: VerdictName;
  /** 0..1. A fact is 1; a Laya Verdict is its (renormalised) probability. */
  confidence: number;
  source: VerdictSource;
  /** The fact, in plain words, when `source` is `fact` or when a fact ruled some Verdicts out. */
  fact: string | null;
  /** Laya's raw answer; null when Laya is unavailable or was skipped because a fact decided. */
  laya: LayaAnswer | null;
  checkedAt: number;
  /** Your correction from the chip's "wrong" control, if any. */
  correction: VerdictName | null;
}

/** Whether Status checks can use Laya right now. */
export interface LayaStatus {
  state: 'loading' | 'ready' | 'unavailable' | 'idle';
  /** Why Laya can't run, and where to put the weights, in plain words; null when it can. */
  problem: string | null;
  /** The ONNX bundle directory Laya loads from. */
  modelDir: string;
}

/** Live Spawned agents of one role. `idle`, `done` (idle on an unseen tab) and `unknown` count in `total` only. */
export interface SpawnTally {
  total: number;
  working: number;
  blocked: number;
}

/** Planner agents: stamped panes plus the Lead agent's Planner declaration. */
export interface PlannerTally extends SpawnTally {
  /**
   * Planner agents running in-process, from the Planner declaration (`tokens.fleet_planners`) on the
   * Lead agent's pane. Included in `total`; they have no status, so never in `working` or `blocked`.
   */
  inProcess: number;
}

/** An Orchestrator's Spawn count, split by the `fleet_role` in each Parent stamp. */
export interface SpawnCount {
  planners: PlannerTally;
  tasks: SpawnTally;
}

/**
 * Unattributed agents: agents whose Orchestrator is unknown, kept apart by why. Never part of any
 * Orchestrator's Spawn count. Each kind is a tally like a Spawn count's.
 */
export interface UnattributedCount {
  /** Agents in a Worktree workspace with no Parent stamp. */
  unstamped: SpawnTally;
  /** Stamped agents whose `fleet_parent` pane no longer exists. */
  parentGone: SpawnTally;
}

/** A Slack-style workspace: exactly one herdr workspace on a primary checkout. */
export interface Workspace {
  /** herdr workspace id, e.g. `wH`. */
  id: string;
  name: string;
  /** Checkout path, or the first pane's cwd when herdr has no repo info. */
  root: string | null;
  /** One per tab that holds an unstamped agent, in herdr tab order. */
  orchestrators: Orchestrator[];
  /**
   * Legacy: the Orchestrator id of a Workspace agent run as a Claude Code tab (`shephrd_level=workspace`). The Workspace
   * agent now runs headless in the server (`workspaceAgent`); this stays for tabs started before that.
   */
  workspaceAgentId: string | null;
  /** Where new Sessions run (`auto` when unset): the Workspace's pin, set from the Mac. */
  runnerDefault?: RunnerPin;
  /**
   * ms: the newest sign of life in the Workspace (an agent turn, a Session started or ended, a message to its agent,
   * a PR merged). The Mac archives a Workspace only 3 days after it (`server/src/workspace-agent/last-activity.ts`).
   */
  lastActivityAt?: number;
  /** The headless Workspace agent (Claude Agent SDK) for this Workspace. */
  workspaceAgent: WorkspaceAgentState;
  /** Recently closed Projects and Sessions you can reopen, newest first. */
  closedSessions: ClosedSession[];
  /** The Workspace agent's Session tracker: every Session it started (live, queued, done or closed), newest first, capped at 100 (`GET /workspaces/:id/agent-sessions` has them all). */
  agentSessions: AgentSessionRow[];
  /**
   * Reminders and routines of this Workspace, for the app's "Automations" section. Always present (empty by default);
   * filled by Fleet through its `scheduled` hook, so it arrives live with every `state` event.
   */
  scheduled: ScheduledItems;
  /**
   * Unattributed agents of this Workspace's repo (`worktree.repo_key`). Worktree workspaces are matched
   * by repo, so every Workspace on the same repo shows the same count.
   */
  unattributed: UnattributedCount;
  /**
   * What an agent found out about the project at `root` in the background: its display name, GitHub repo and logo.
   * Absent for a Workspace that is never profiled (no root, or the home directory).
   */
  profile?: WorkspaceProfile;
  /**
   * The project's logo, found once by a headless read-only Claude Code run over `root` (`workspaces/logos.ts`) and kept
   * in Shephrd's data dir. Absent for a Workspace with no profilable root; clients draw a monogram tile until `found`.
   */
  logo?: WorkspaceLogo;
}

/**
 * Where a Workspace's logo came from, best first: an app icon (AppIcon.appiconset, .icns, Android mipmap, Expo icon), a
 * file named `logo`, a web favicon/apple-touch icon, an image the README shows, an icon a manifest declares
 * (package.json, app.json, web manifest, Tauri), a path only the agent found, a social/og image, then the GitHub
 * organisation's avatar. `manual` is a per-Workspace override (`scripts/fetch-logos.ts --override`), only for a repo
 * with no usable logo of its own.
 */
export type WorkspaceLogoKind = 'app-icon' | 'logo' | 'favicon' | 'readme' | 'manifest' | 'agent' | 'social' | 'github' | 'manual';

/**
 * A Workspace's logo (`workspaces/logos.ts`). Fetched once per Workspace, never generated: `none` means nothing in the
 * repo or on GitHub qualified, and clients show the monogram. Re-run only by `POST /workspaces/:id/logo/refetch`, when the
 * Workspace's root changes, or a day after a `none`/`failed` attempt.
 */
export interface WorkspaceLogo {
  /** `pending` is queued, `fetching` while the run reads the repo. */
  status: 'pending' | 'fetching' | 'found' | 'none' | 'failed';
  /** `GET /api/workspaces/:id/logo?v=…` (a 256 px PNG when it could be made), or null when there is none yet. */
  url: string | null;
  kind: WorkspaceLogoKind | null;
  /** Repo-relative path of the chosen file, `github:<owner>` for an organisation avatar, or `override:<file>`. */
  source: string | null;
  /**
   * The ground to draw it on: `dark` for light marks on transparent, `light` for dark marks on transparent, null when it
   * is opaque or reads on either. Without it a white glyph vanishes on a light tile, and a black one on a dark tile.
   */
  ground: 'dark' | 'light' | null;
  /** When it was found (epoch ms). */
  foundAt: number | null;
  /** When the last run started (epoch ms). */
  attemptedAt: number | null;
  /** Why the last run failed (`failed` only). */
  error: string | null;
}

/**
 * A Workspace's project, as the Workspace profiler read it from the code (`workspaces/profile.ts`). Profiling runs in
 * the background after a Workspace first appears and never delays anything; until it's `ready` the web shows the
 * herdr label and initials.
 */
export interface WorkspaceProfile {
  /** `syncing` while the checkout is fetched and maybe pulled; `profiling` while the agent reads it. */
  state: 'syncing' | 'profiling' | 'ready' | 'failed';
  /** The project's name as people write it ("Shephrd", not "shephrd"); null keeps the herdr label. */
  name: string | null;
  /** One line on what the project is. */
  description: string | null;
  /** `owner/repo` of the GitHub remote. */
  github: string | null;
  /** Same-origin URL of the logo (`GET /api/workspaces/:id/logo`), or null for initials. Mirrors `Workspace.logo.url`. */
  logoUrl: string | null;
  /** The commit the profile was read at; a new HEAD after a sync means it is read again. */
  sha: string | null;
  /** The latest sync with the remote, or null before the first (or when the root isn't a git checkout). */
  sync: WorkspaceSync | null;
}

/**
 * One sync of a Workspace's checkout with its remote (`workspaces/sync.ts`): fetched, and fast-forwarded when that is
 * safe. Runs when the app starts.
 */
export interface WorkspaceSync {
  /** HEAD after the sync. */
  head: string;
  branch: string | null;
  /** e.g. `origin/main`; null when the branch tracks nothing. */
  upstream: string | null;
  /** Commits on the branch that its upstream doesn't have, and the reverse (after any pull). */
  ahead: number;
  behind: number;
  /** Commits this sync fast-forwarded. */
  pulled: number;
  /** Why it wasn't fetched or pulled, in plain words; null when nothing got in the way. */
  note: string | null;
  syncedAt: number;
}

/**
 * Shephrd starting herdr itself because no herdr server answered on its socket (server/src/herdr/autostart.ts).
 * `starting` while it waits for the new server to answer; `failed` when it didn't (`message` says why, in plain words).
 */
export interface HerdrStart {
  state: 'starting' | 'failed';
  message: string | null;
  /** When this attempt began, ms since epoch. */
  at: number;
}

export interface FleetState {
  herdrConnected: boolean;
  herdrVersion: string | null;
  /** Shephrd's own attempt to start herdr; null when it isn't starting one (herdr is up, or was never down). */
  herdrStart?: HerdrStart | null;
  workspaces: Workspace[];
  /** Status checks fall back to facts only while this is not `ready`. */
  laya: LayaStatus;
  updatedAt: number;
}

export type ChatRole = 'user' | 'assistant' | 'tool' | 'system';

export interface ToolCall {
  name: string;
  /** Short human-readable hint: a command description, file path, or pattern. */
  hint: string;
  /** The harness's tool-call id; its result is matched to it. */
  id?: string;
  /** `pending` until its result is in the transcript; `error` when the tool failed. */
  state?: 'pending' | 'ok' | 'error';
  /** What the chat renders for this call beyond the hint: a command, a diff, a todo list, a file link (ovis-style). */
  detail?: ToolDetail;
  /** Images the tool returned (a Read of a .png, a screenshot tool), stored server-side; at most 4. */
  images?: ToolImage[];
  /** What a Workspace-agent Session tool (`spawn_session`, `send_to_session`, `close_session`, `reopen_session`) returned, trimmed: the chat row reads the Session it acted on, a queued spawn or the refusal from it. */
  result?: string;
}

/** One image in a tool result. `url` is same-origin `/api/media?path=<stored copy>` (read-only; the LAN already serves it). */
export interface ToolImage {
  url: string;
  /** Pixel size when known; null otherwise. */
  width?: number | null;
  height?: number | null;
}

/** Structured detail of one tool call, by kind. Large text is trimmed on the server. */
export type ToolDetail =
  | { kind: 'shell'; command: string; description: string | null; output: string | null }
  | { kind: 'edit'; file: string; before: string; after: string }
  | { kind: 'write'; file: string; lines: number }
  | { kind: 'read'; file: string; line: number | null }
  | { kind: 'search'; pattern: string; path: string | null }
  | { kind: 'todos'; todos: { content: string; status: 'pending' | 'in_progress' | 'completed' }[] }
  | { kind: 'agent'; description: string; prompt: string | null; subagent: string | null }
  | { kind: 'web'; url: string | null; query: string | null }
  | { kind: 'mcp'; server: string; tool: string; input: string | null };

export interface ChatMessage {
  id: string;
  role: ChatRole;
  text: string;
  ts: number;
  tools?: ToolCall[];
  prUrl?: string;
  /** `text` split into markdown and validated ```ui blocks (rich-ui.ts). Absent when the text has no rich UI. */
  rich?: RichSegment[];
  /** The model's reasoning, on an assistant message that carries only that (eve: `text` is empty). Apps draw a "Thinking…" / "Reasoning" fold. */
  reasoning?: string;
  /** True while this reply is still arriving (the text grows): the apps show a caret. Absent once it is whole. */
  streaming?: boolean;
  /**
   * The Workspace agent's acknowledgment of one of your messages (its chat only; absent everywhere else, and on
   * `[report]` / `[reminder]` turns). Derived on the server from the transcript and the agent's live status.
   */
  ack?: MessageAck;
  /**
   * The decision this message asked the user for (`ask_decision`, or a Session's `report_to_workspace` with `choices`):
   * its choices render as buttons under the bubble. Attached on the server from the ledger (chat-decisions.ts).
   */
  decision?: MessageDecision;
  /**
   * The message this one replies to (yours only). The apps send the reply as text with a one-line header the agent
   * reads (`[reply to <id>] "<quote>"`, or the Needs-you `Re: <title> (<kind> <id>) — …`). The server takes the header
   * out of `text` and puts it here (docs/API.md "Replies").
   */
  replyTo?: ReplyRef;
  /**
   * Set on a user turn Shephrd wrote, not the user: a `[report]` (Session reports, routines), a `[reminder]` that
   * fired, a context compaction's summary or a `[shephrd]` prompt (`ChatNotice.kind`). Both apps fold it to one row from these fields instead of showing the raw text as your bubble. Parsed on the
   * server (transcripts/notice.ts), so the Mac and the iPhone fold the same turns the same way.
   */
  notice?: ChatNotice;
  /**
   * Set on a user turn another agent sent this one: the Workspace agent's `[from the Workspace agent] …` relay into a
   * Session (send_to_session, message_project, a reopen), or a Project agent's `[shephrd] Message from your Project
   * agent: …` to its Worker. Both apps draw it as a labeled message block, not your bubble. The agent still reads the
   * tagged text; parsed once on the server (transcripts/notice.ts `relayOf`). Never set together with `notice`.
   */
  relay?: ChatRelay;
}

/**
 * A message one agent sent another (`ChatMessage.relay`). `from` is who sent it; the receiver is the chat it sits in.
 * `body` is the text without its tag: what the block shows and copies.
 */
export interface ChatRelay {
  from: 'workspace-agent' | 'project-agent';
  body: string;
}

/**
 * What a reply quotes: the original's id (a transcript message id, or a Needs-you item id such as `outcome:req_…`)
 * and a short one-line quote of it. Clients scroll to `id` when the quote is tapped, if that message is loaded.
 */
export interface ReplyRef {
  id: string;
  quote: string;
}

/**
 * A turn Shephrd (not you) wrote into an agent's conversation, parsed (transcripts/notice.ts). Both apps show it as a
 * small centered chip, never as your bubble, and open it to `body`. `kind` is the tag set where Shephrd sent it:
 * - `report`: a `[report]` (Session reports, routines). Consecutive reports collapse into one "📥 N updates read" chip.
 * - `reminder`: a `[reminder]` that came due, including the Session health check. "⏰ Reminder: <title>".
 * - `compaction`: the continuation summary after the agent's context was compacted. "Context compacted".
 * - `shephrd`: a `[shephrd]` prompt (a scheduled run or review, an alignment interview). `title` is its first line.
 * `summary` is the one line a folded row shows; `body` is the whole text without its tag. `name` / `tabId` are the
 * Session or Project it is about, when the text names one. `title` is a reminder's title ("Session health check").
 */
export interface ChatNotice {
  kind: 'report' | 'reminder' | 'compaction' | 'shephrd' | 'supervisor';
  summary: string;
  body: string;
  name?: string;
  tabId?: string;
  title?: string;
}

/** A Session the Workspace agent acted on while handling a message: the tab id when known, and its name. */
export interface AckTarget {
  /** Herdr tab id (`wH:tCP`), or null when only a name is known (a spawn whose result isn't in yet). */
  ref: string | null;
  label: string;
}

/**
 * How the Workspace agent handled one of your messages. `state`: `working` while its turn is still running (the app
 * shows "Seen"), `done` once it ended (👍), `error` when the turn failed (`error` says why). `kind` is what the turn did,
 * so a turn with no text still shows something: `replied` (it wrote text: no extra line), `sent` (only tool calls, among
 * them `send_to_session`: "👍 Sent to <targets>"), `started` (`spawn_session`: "👍 Started <targets>"), `noted` (other
 * tools or nothing: "👍 Noted"). Null while working with nothing done yet.
 */
export interface MessageAck {
  state: 'working' | 'done' | 'error';
  kind: 'replied' | 'sent' | 'started' | 'noted' | null;
  targets: AckTarget[];
  error?: string | null;
}

/**
 * Where a page of a transcript sits (`?limit=&before=` on the content routes): `cursor` is the oldest message's id in
 * this page, passed as `before` for the page before it; `hasMore` says whether there is one.
 */
export interface TranscriptPage {
  cursor: string | null;
  hasMore: boolean;
}

/**
 * Why an agent's chat was read from its screen (herdr `pane.read`) instead of a transcript:
 * - `no-session`: a Claude Code pane herdr reports no session id for (yet);
 * - `transcript-not-found`: no transcript file for its session id;
 * - `headless-refused`: the session herdr bound to the pane is a headless (Agent SDK / `claude -p`) run, refused;
 * - `opencode-not-found`: an OpenCode pane with no session in its database;
 * - `codex-not-found`: a Codex pane with no rollout file (`~/.codex/sessions/**`) for its session id or cwd yet;
 * - `devin-not-found`: a Devin pane with no session in Devin's `sessions.db` for its session id or cwd yet;
 * - `no-transcript-harness`: a harness Shephrd reads no transcript for (gemini, droid, a shell…);
 * - `not-an-agent`: herdr reports no agent on the pane;
 * - `cloud-pane`: a cloud Session's mirror pane (`shephrd_runner=cloud`): the agent runs on its box, so no local
 *   transcript exists and the chat is its screen. Expected, not a miss (`fallbacks.expected` counts it).
 * - `cloud-exec`: a cloud Session's transcript could not be read over exec (box silent, no transcript file yet, or paused),
 *   so the chat fell back to the cached mirror screen. A miss: it says the exec path is not carrying the chat.
 */
export type FallbackReason =
  | 'no-session'
  | 'transcript-not-found'
  | 'headless-refused'
  | 'opencode-not-found'
  | 'codex-not-found'
  | 'devin-not-found'
  | 'no-transcript-harness'
  | 'not-an-agent'
  | 'cloud-pane'
  | 'cloud-exec';

/** `GET /api/stats/transcripts`: how chats were read since the server started (`server/src/transcripts/stats.ts`). */
export interface TranscriptStats {
  since: number;
  /** Transcript reads: `refresh` calls, how many found nothing new (a `stat` only), bytes parsed, trackers made. */
  transcripts: { polls: number; unchanged: number; bytesRead: number; trackersCreated: number };
  /** Screen reads (`pane.read`): reads sent to herdr, served from the cache, and joined to one already in flight. */
  screens: { reads: number; cacheHits: number; coalesced: number; bytes: number };
  /** Every fallback to a screen read, by reason, and per pane (with its reason and the session herdr bound). */
  fallbacks: { total: number; /** Of `total`, the ones that are by design (`cloud-pane`). */ expected: number; byReason: Partial<Record<FallbackReason, number>>; byPane: { paneId: string; reason: FallbackReason; count: number; sessionId: string | null; cwd: string | null; lastAt: number }[] };
}

export type ChannelContent =
  /** `page` is set when the request asked for one (`limit`); without it `messages` is the whole transcript. */
  | { mode: 'transcript'; sessionId: string; messages: ChatMessage[]; page?: TranscriptPage; offline?: boolean }
  /** `offline`: the agent is gone (a finished or disconnected Session). On a transcript, `messages` are its last known conversation (the harness file, else what Shephrd kept); on a terminal, none could be read and `text` is empty. */
  | { mode: 'terminal'; text: string; offline?: boolean };

/**
 * `GET /sessions/:id/chat` (also on the LAN): a live Session's Lead chat, paged like `/agents/:paneId/content`. Follow
 * SSE `messages` for `paneId` to keep it live. `POST /sessions/:id/messages` `{text}` sends to the same agent.
 */
export type SessionChat = ChannelContent & { paneId: string };

// ---- Tabs: new and closed from the app ------------------------------------------

/**
 * The harnesses a new tab or Session can start (herdr `agent.start` kinds). Every one has a transcript Shephrd reads:
 * Claude Code's JSONL, Codex's rollout JSONL, OpenCode's and Devin's SQLite (`server/src/transcripts/`).
 */
export type TabAgentKind = 'claude' | 'codex' | 'opencode' | 'devin';

/** Every `TabAgentKind`, for validating a request body. */
export const TAB_AGENT_KINDS: readonly TabAgentKind[] = ['claude', 'codex', 'opencode', 'devin'];

/**
 * `GET /api/settings` (also on the LAN) / `PUT /api/settings` `{orchestrator?, worker?}`: the "primary harness" —
 * the `TabAgentKind` Shephrd starts an agent on when the caller didn't pick one (`server/src/settings.ts`,
 * `<dataDir>/settings.json`).
 * - `orchestrator`: orchestrator-level agents — the tab Workspace agent, a Project (`start_project`,
 *   `POST /workspaces/:id/tabs` when `kind` is omitted), a Session (`spawn_session` without `harness`), an idea's
 *   planning agent.
 * - `worker`: a local Worker `spawn_worker` starts.
 * Both default to `claude`. Primary changes update headless Workspace chats and migrate open local Claude/Codex/Devin
 * sessions when idle. Cloud Sessions still require Claude.
 */
export interface HarnessSettings {
  orchestrator: TabAgentKind;
  worker: TabAgentKind;
}

/** Prompt enrichment before a Session starts (`GET`/`PUT /api/settings/enrich`): on by default, `model` a fast one. */
export interface EnrichSettings {
  enabled: boolean;
  model: string;
  /** Time-box of the read-only pass; on timeout the Session starts with the original prompt. */
  timeoutSeconds: number;
}

/** An image attached to a new tab's first Message, base64 in the JSON body. */
export interface NewTabImage {
  /** `image/png`, `image/jpeg`, `image/gif` or `image/webp`. */
  mime: string;
  /** The file's bytes, base64 (no `data:` prefix). */
  data: string;
}

/**
 * `POST /api/workspaces/:id/tabs`: a new herdr tab in the Workspace's root, with an agent started in it. The tab is
 * labelled from `prompt`, so herdr and the app show the same name.
 */
export interface NewTabRequest {
  /** Omitted: the `orchestrator` primary harness (`HarnessSettings`); `claude` with `runner: 'cloud'`. */
  kind?: TabAgentKind;
  /** `cloud`: an Instabox Session (its own box and branch, Claude Code only; 409 while Settings → Instabox is off, 422 when the repo can't run in a box) instead of a local tab. */
  runner?: 'cloud' | 'local';
  /** What needs to be done: sent to the agent as its first Message once it is ready. */
  prompt: string;
  /** Saved on the server; their paths are appended to `prompt` for the agent to read. */
  images?: NewTabImage[];
}

/** The new tab: its herdr tab id (the Orchestrator id, once the agent is detected) and the agent's pane. */
export interface NewTabResult {
  tabId: string;
  paneId: string;
}

/**
 * One thing the Close check found that closing the tab could lose. `warn` pauses the close until you close anyway;
 * `info` is shown with it but never pauses on its own.
 */
export interface CloseFinding {
  kind: 'uncommitted' | 'unpushed' | 'open-pr' | 'working' | 'blocked' | 'spawned' | 'laya';
  severity: 'warn' | 'info';
  /** One line, in plain words. */
  text: string;
  /** Optional preformatted detail: file list, commit list, the log line Laya read. */
  detail: string | null;
  /** A PR or other link to look into. */
  url: string | null;
}

/** The Close check of one Orchestrator: what its recent logs, checkouts and PRs say would be lost. */
export interface CloseCheck {
  orchestratorId: string;
  findings: CloseFinding[];
  /**
   * Laya's read of the recent log: P(unsaved work) and P(unfinished or waiting on you), null when it didn't run
   * (`problem` says why). The git and PR checks run either way.
   */
  laya: { ran: boolean; problem: string | null; unsaved: number | null; pending: number | null };
  checkedAt: number;
}

/**
 * `POST /api/orchestrators/:id/close` `{force?}`: `closed` when the tab was closed; otherwise the Close check paused it
 * on a `warn` finding and nothing was closed. `force` skips the check (you looked, and close anyway).
 */
export interface CloseResult {
  closed: boolean;
  check: CloseCheck | null;
}

/**
 * The facts behind a tab's close button (`GET /api/sessions/:id/close-preview`). They come from real state (herdr,
 * git, the reported plan) and never from a model. Git counts describe what closing would drop: they are only read
 * for a Session in its own worktree, since closing a tab in the primary checkout never touches its files.
 */
export interface ClosePreviewFacts {
  /** The Session's branch, or the checkout's current branch; null when unknown. */
  branch: string | null;
  /** Uncommitted files in the worktree. */
  uncommitted: number;
  /** Commits not on the branch's upstream (or, with no upstream, on no remote). */
  unpushed: number;
  /** Live Workers (Spawned agents working or waiting on you); closing the tab stops them. */
  workers: number;
  /** "its plan is running (3/8 merged)" or a fleet-run tag, when work is still under way; else null. */
  plan: string | null;
  /** The Lead agent is mid-turn. */
  working: boolean;
  /** The Lead agent or a Worker is waiting on your answer. */
  waiting: boolean;
  /** Whether the git facts were read (a Session worktree that git could read). */
  gitRead: boolean;
}

/** How the AI summary turned out: `skipped` for an idle tab or when not asked for. */
export type ClosePreviewSummaryStatus = 'ready' | 'timeout' | 'failed' | 'skipped';

/**
 * `GET /api/sessions/:id/close-preview?summary=1`. `active` means closing needs a confirmation; otherwise the tab can
 * close straight away. `summary` is 2–4 plain lines from the cheap model (what it was doing, what's unfinished, what
 * would be lost), present only when `summaryStatus` is `ready`; the facts never depend on it.
 */
export interface ClosePreview {
  orchestratorId: string;
  active: boolean;
  /** Why it is active, in words ("working right now", "2 uncommitted files"); empty when idle. */
  reasons: string[];
  facts: ClosePreviewFacts;
  /** Closing would drop uncommitted or unpushed work: only "Close & discard" is offered. */
  lossy: boolean;
  summary: string | null;
  summaryStatus: ClosePreviewSummaryStatus;
  checkedAt: number;
}

/**
 * `POST /api/sessions/:id/close` `{discard?, confirmed?}`. The same close path as the Workspace agent's `close_session`
 * (recorded, reopenable from "Closed", worktree removed when clean), and it stops the agent and its live Workers.
 * Without `confirmed`, an active tab is not closed (`preview` says why); with lossy work, only `discard` closes it.
 */
export interface CloseSessionRequest {
  discard?: boolean;
  confirmed?: boolean;
}

export interface CloseSessionResult {
  closed: boolean;
  /** Why it was not closed. */
  reason: string | null;
  /** The `ClosedSession` id it can be reopened from. */
  closedId: string | null;
  removedWorktree: boolean;
  /** Workers whose panes were closed. */
  stoppedWorkers: number;
  /** Set when it refused because the tab became active since the preview. */
  preview: ClosePreview | null;
}

/** One choice on a blocked agent's prompt. `key` is the keystroke that picks it. */
export interface PromptOption {
  key: string;
  label: string;
  description: string | null;
}

/**
 * `GET /api/agents/:paneId/prompt`: the choice a blocked agent's screen is waiting on, parsed by a one-off acpx
 * model call. `parsing` while that call runs; `failed` (with `error`) when acpx can't run or the reply isn't JSON,
 * so the UI falls back to the raw screen. `prompt` is null when the screen isn't waiting on a choice.
 */
export type PanePrompt =
  | { status: 'parsing' }
  | { status: 'failed'; error: string }
  | { status: 'ready'; prompt: { question: string | null; options: PromptOption[]; freeText: boolean } | null };

/**
 * What an Update in the Group chat reports. A Status check posts `needs-you`, `run-done` and `progress`
 * (Progressing with a changed tab label); `pr` is posted when a PR is opened in a Fleet run.
 * `finished`, `blocked`, `started`, `joined`, `left`, `broadcast` and `note` are no longer posted:
 * they stay only so older rows still render. * `message` is a Message you sent one Orchestrator from the Group chat with `@name`.
 */
export type FeedKind =
  | 'needs-you'
  | 'run-done'
  | 'finished'
  | 'blocked'
  | 'started'
  | 'progress'
  | 'pr'
  | 'joined'
  | 'left'
  | 'broadcast'
  | 'note'
  | 'pa-command'
  | 'pa-action'
  | 'message';

/**
 * A post in a Workspace's Group chat (#fleet-updates): an Update made on an Orchestrator's behalf, or the PA's
 * announcement of what it did (`pa-command`: a raw-CLI fallback command as it runs; `pa-action`: a Message or
 * Revive request it sent through Shephrd's tools).
 */
export interface FeedPost {
  id: number;
  workspaceId: string;
  kind: FeedKind;
  /** Pane the post is about; null for posts written by the user. */
  paneId: string | null;
  /** The Orchestrator (tab id) the Update is from; null on posts written before Updates came from Verdicts. */
  orchestratorId?: string | null;
  author: string;
  /** `orchestrator` for posts about an agent, `you` for posts the user wrote, `pa` for the PA's announcements. */
  role: 'orchestrator' | 'you' | 'pa';
  /** On `pa` posts: whether the PA turn that did it was prompted by you or not. */
  origin?: PaOrigin;
  text: string;
  /** Optional preformatted block (terminal excerpt for blocked agents). */
  detail: string | null;
  ts: number;
}

/** Events pushed over `/api/events` (Server-Sent Events). */
/**
 * One Workspace's part of a `state-patch`: its top-level fields that changed since the last `state` or `state-patch`,
 * each replaced whole. A field that went away is sent as `null`. Fields left out are unchanged.
 */
export type WorkspacePatch = { id: string } & { [K in Exclude<keyof Workspace, 'id'>]?: Workspace[K] | null };

export type ServerEvent =
  | { type: 'state'; state: FleetState }
  /**
   * Part of `state` changed, with the same Workspaces in the same order and the same herdr and Laya fields: apply each
   * patch to the Workspace with its id. Anything else changing sends a whole `state`, as does connecting, and a whole
   * `state` follows every few minutes regardless, as a resync point.
   */
  | { type: 'state-patch'; workspaces: WorkspacePatch[]; updatedAt: number }
  | { type: 'messages'; paneIds: string[]; sessionId: string; messages: ChatMessage[] }
  | { type: 'feed'; post: FeedPost }
  | { type: 'pa-status'; status: PaStatus }
  /** A whole PA message, new or replaced (a user turn, a finished reply, an error). */
  | { type: 'pa-message'; message: PaMessage }
  /** Streamed text appended to the PA message `id` while its reply is in flight. */
  | { type: 'pa-delta'; id: string; text: string }
  /** Every idea, whole, whenever one changed (`GET /api/ideas` gives the same list on connect). */
  | { type: 'ideas'; ideas: Idea[] }
  /** One agent's MCP servers and skills changed (see docs/API.md "Agent tools"). */
  | CapabilitiesEvent
  /** The skills registry changed (see docs/API.md "Skills"). */
  | SkillsEvent
  /** The server is updating itself or about to go away and come back (see docs/API.md "Updates"). */
  | ServerLifecycleEvent
  | ShephrdEvent;

// ---- PA -----------------------------------------------------------------------

/** The harness the PA runs on, driven through acpx. */
export type PaAgent = 'claude' | 'codex' | 'devin';

/**
 * Why a PA turn runs: `prompted` when you asked it something, `unprompted` when Shephrd woke it (a Verdict, #13).
 * Every Group chat announcement of what the PA did carries its turn's origin.
 */
export type PaOrigin = 'prompted' | 'unprompted';

/** One tool call the PA made during a reply, as shown in the PA chat. */
export interface PaToolUse {
  /** The ACP tool call id. */
  id: string;
  /** Shephrd tools by their own name (`read_pane`); other tools by the harness's title. */
  name: string;
  /** Short human-readable hint: the command, pane or Orchestrator it acted on. */
  hint: string;
  /** True for a raw shell / herdr CLI command: the fallback, announced in the Group chat. */
  fallback: boolean;
  status: 'running' | 'done' | 'failed';
}

/** One turn in the PA chat. There is one PA chat for all of Shephrd. */
export interface PaMessage {
  id: string;
  role: 'user' | 'assistant' | 'system';
  text: string;
  ts: number;
  /** Workspace the user was in when this turn was sent; null when sent from nowhere in particular. */
  workspaceId: string | null;
  /**
   * Where the turn was sent: `group-chat` when you wrote it in `workspaceId`'s Group chat, whose view then shows it and
   * its reply beside the Updates; absent for the PA chat. Every turn is in the PA chat either way: one PA, one memory.
   */
  via?: 'group-chat';
  /** True while the reply is still streaming in. */
  streaming?: boolean;
  /**
   * On an assistant reply: ms epoch it finished. A Group chat places the reply there, after the actions it announced
   * while it ran. Absent while streaming and on replies before #12.
   */
  endedAt?: number;
  /** True when the turn failed; `text` then explains why in plain words. */
  error?: boolean;
  /** On an assistant reply: the tool calls it made, in order. */
  tools?: PaToolUse[];
  /** On an assistant reply: whether that turn was prompted or unprompted. Absent on replies before #11. */
  origin?: PaOrigin;
}

export interface PaStatus {
  /** The harness in use, or null when no PA harness was found. */
  agent: PaAgent | null;
  /** True while a turn is in flight or queued. */
  busy: boolean;
  /** Why the PA can't run right now (acpx or the harness is missing), in plain words; null when it can. */
  problem: string | null;
  /** Harnesses found where the server can run them, Claude Code first. */
  installed: PaAgent[];
  /** Model the PA runs on, or null for the harness's own default. */
  model: string | null;
  /** What the user chose in the PA settings. */
  settings: PaSettings;
  /** True while the PA's acpx session is being set up; the first start can download the adapter for minutes. */
  starting: boolean;
  /** The PA's Standing instructions, verbatim as it is told them. Instructions, not enforcement (docs/adr/0003). */
  standingInstructions: string;
}

/**
 * The PA settings, kept in `<dataDir>/pa/settings.json` and set with `PUT /api/pa/settings`.
 * A repo's `.fleet` recipe never changes these.
 */
export interface PaSettings {
  /** The chosen harness; null means automatic: the first installed in `PA_AGENTS` order. */
  agent: PaAgent | null;
  /** Model passed to acpx as `--model`; null means the harness's own default. */
  model: string | null;
}

/** `GET /api/pa`: the PA's status and its chat, oldest first. */
export interface PaChat {
  status: PaStatus;
  messages: PaMessage[];
}
export * from './figma.ts';
export { LOCAL_REASONS, LOCAL_REASON_TEXT, RUNNER_CODE_LABEL, RUNNER_CODES, isLocalReason, isRunnerCode, runnerOrderText } from './runner-policy.ts';
export type { LocalReason, RunnerCode } from './runner-policy.ts';
