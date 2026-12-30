// Shephrd's own wire types, layered on the fleet model forked from fleet-hq (index.ts).
// Terms follow CONTEXT.md: Workspace agent (namespace level), Project agent (feature/bug level), Worker.
// Type-only, like the rest of this package.

import type { RunnerCode } from './runner-policy.ts';
import type { SupervisorEvent } from './supervisor.ts';
import type { ProdWatchEvent } from './prodwatch.ts';
import type { AgentStatus, ChatMessage } from './index.ts';
import type { CanvasChip } from './canvases.ts';
import type { Artifact } from './artifacts.ts';
import type { OrchestratorHarness } from './orchestrator-harness.ts';
import type { ActionItemsSummary } from './actionItems.ts';
import type { SlackSummary } from './slack.ts';
import type { OrphanProcess, SystemLoad } from './system.ts';

/**
 * Where an agent sits in the hierarchy.
 * - `workspace`: the Workspace agent, one per Workspace (repo folder). Supervises every Project in it.
 * - `project`: a Project agent, the Lead agent of a tab working on one feature or bug.
 * - `worker`: a Spawned agent (planner or task) that a Project agent launched.
 */
export type AgentLevel = 'workspace' | 'project' | 'worker';

// ---- Project plan ---------------------------------------------------------------

export type TodoStatus = 'queued' | 'running' | 'review' | 'merged' | 'blocked' | 'failed';

/** One slice of a Project's plan: a ticket a Worker implements and delivers as one PR. */
export interface Todo {
  /** Stable within the plan, e.g. the tracker id `CAP-331` or `t3`. */
  id: string;
  title: string;
  /** One line under the title: "Running tests · 14 of 22 passing". */
  detail: string | null;
  status: TodoStatus;
  /** Short badge, e.g. "Island fix" or "PR review". */
  tag: string | null;
  /** Harness doing it: "Claude Code", "Devin cloud", "OpenCode"; null when unassigned. */
  assignee: string | null;
  /** The Worker's herdr pane, when it has one; lets the app open its transcript. */
  paneId: string | null;
  /** PR number once opened. */
  pr: number | null;
  /** Right-aligned meta: "12m", "Queued", "3m". */
  meta: string | null;
  /**
   * When a `report_plan` first marked it `merged` (server-stamped, kept across repeat reports, cleared if it leaves
   * `merged`). Absent on plans stored before completion times.
   */
  completedAt?: number | null;
}

export interface Wave {
  /** 1-based. */
  n: number;
  /** "Share token table, public preview route, OG image renderer". */
  summary: string;
  status: 'queued' | 'running' | 'merged' | 'failed';
  /** "Starts when wave 3 merges". */
  note: string | null;
  todos: Todo[];
  /** When a report first marked the wave `merged` (same rules as `Todo.completedAt`). */
  completedAt?: number | null;
}

export interface PullRequest {
  number: number;
  title: string;
  url: string | null;
  /** "Draft · 14 of 22 checks passing". */
  detail: string | null;
  state: 'draft' | 'review' | 'approved' | 'merged' | 'closed';
  additions: number | null;
  deletions: number | null;
}

/**
 * What a Project agent reports about its run, through the shephrd MCP tool `report_plan`. The server keeps the
 * latest one per Orchestrator in SQLite; the herdr tab label stays the source of truth for the progress tag.
 */
export interface ProjectPlan {
  orchestratorId: string;
  workspaceId: string;
  title: string;
  status: 'draft' | 'planning' | 'running' | 'review' | 'done' | 'failed';
  /** The run's root branch, e.g. `fleet/share-links`. */
  branch: string | null;
  /** Tracker id of the PRD, e.g. `CAP-212`. */
  prd: string | null;
  prdUrl: string | null;
  waves: Wave[];
  pullRequests: PullRequest[];
  /** The final PR from `branch` to main, when opened. */
  finalPr: PullRequest | null;
  startedAt: number | null;
  updatedAt: number;
  /** When a report first set `status: done` (same rules as `Todo.completedAt`). */
  completedAt?: number | null;
}

// ---- Session todos --------------------------------------------------------------

/** `declined` is a decision with a written reason (`declinedReason`), never a silent drop. */
export type SessionTodoStatus = 'pending' | 'in_progress' | 'done' | 'declined';
/** Who wrote an item or a log line: the Session's own agent, the Workspace agent (orchestrator) or the user (through either). */
export type SessionTodoAuthor = 'agent' | 'orchestrator' | 'user';

/** One line of an item's history: a note, and the subtask that did the work when it says so. */
export interface SessionTodoLog {
  at: number;
  by: SessionTodoAuthor;
  text: string;
  /** The subtask (`SessionTodo.id`) that did the work this line records. */
  subtaskId: string | null;
}

/**
 * One item of a Session's living todo list (`todo_*` MCP tools; server/src/store/session-todos.ts). The list is flat:
 * a subtask carries its parent's id (one level). Written by the Session's agent first thing it starts something and
 * kept current by it; the Workspace agent may edit any Session's list. A Session may not report delivered or done
 * while an item is `pending` or `in_progress`.
 */
export interface SessionTodo {
  /** `s1`, `s2`, … unique within the Session; never reused. */
  id: string;
  title: string;
  status: SessionTodoStatus;
  /** Why it was declined; set exactly when `status` is `declined`. */
  declinedReason: string | null;
  /** The item this is a subtask of; null for a top-level item. */
  parentId: string | null;
  addedBy: SessionTodoAuthor;
  /** Newest last. */
  log: SessionTodoLog[];
  createdAt: number;
  updatedAt: number;
  /** When it became `done` or `declined`; cleared if it is reopened. */
  completedAt: number | null;
}

/**
 * A Project or Session as an item of the Workspace's todo list (the right column of the Workspace agent tab). Kept in
 * `shephrd.db` by tab id (`server/src/store/list-items.ts`), so it outlives the tab: a done item stays in the list,
 * checked, until you archive it, even after its tab was closed automatically.
 */
export interface ListItemFields {
  /** When it became done (its plan reported `done`, its run was judged done, or it was closed). Recorded once; cleared if it starts working again. */
  completedAt?: number | null;
  /** When you archived it (it moves to the Archived section); null while it is in the list. */
  archivedAt?: number | null;
  /** Done / total of its children: plan todos (merged = done), else its live Workers. */
  progress?: { done: number; total: number };
}

// ---- Calendar: meetings with agents --------------------------------------------

/**
 * A slot on the "Today with agents" calendar.
 * - `alignment`: a voice interview in which the agent asks one alignment question at a time.
 * - `run`: a scheduled prompt; at `startsAt` the server sends `prompt` to the agent (a fleet run, a sweep, …).
 * - `review`: a scheduled read-out of a Project's state by its agent.
 */
export type MeetingKind = 'alignment' | 'run' | 'review';

export interface Meeting {
  id: string;
  workspaceId: string;
  /** The Orchestrator the meeting is with; null means the Workspace agent. */
  orchestratorId: string | null;
  kind: MeetingKind;
  title: string;
  /** Second line: "Coinbase · 10 min". */
  subtitle: string | null;
  startsAt: number;
  durationMin: number;
  /** For `run`: the text sent to the agent when due. For `alignment`: what to align on. */
  prompt: string | null;
  /** RFC 5545 RRULE subset: `FREQ=DAILY` / `FREQ=WEEKLY;BYDAY=MO,WE` / null for once. */
  recurrence: string | null;
  status: 'scheduled' | 'live' | 'done' | 'missed' | 'cancelled';
  /** Small chips under the slot: "PRD", "Plan", "Todos". */
  chips: string[];
  createdAt: number;
}

export interface NewMeetingRequest {
  workspaceId: string;
  orchestratorId: string | null;
  kind: MeetingKind;
  title: string;
  startsAt: number;
  durationMin: number;
  prompt?: string | null;
  recurrence?: string | null;
}

// ---- Alignment interviews (voice mode) -----------------------------------------

export interface AlignmentQuestion {
  id: string;
  /** "If a signal crosses its alert price twice in an hour, do we notify again or stay quiet?" */
  text: string;
  /** Quick answers shown as chips; empty for free answers. */
  options: string[];
  answer: string | null;
  answeredAt: number | null;
}

/**
 * One voice interview with an agent. The agent drives it through the MCP tools `ask_alignment_question` and
 * `finish_alignment`; the app speaks each question, records the spoken answer and posts it back.
 */
export interface Alignment {
  id: string;
  workspaceId: string;
  orchestratorId: string;
  /** The pane the interview talks to. */
  paneId: string;
  topic: string;
  meetingId: string | null;
  /** Total questions the agent expects to ask, when it said. */
  expected: number | null;
  questions: AlignmentQuestion[];
  /** What the agent will do with the answers: "Answers go into the CAP-219 PRD when you end the call." */
  outcome: string | null;
  status: 'live' | 'paused' | 'done' | 'cancelled';
  startedAt: number;
  endedAt: number | null;
}

/** The orb's five states (design: "Voice orb states"). */
export type OrbState = 'listening' | 'composing' | 'searching' | 'connecting' | 'breathing';

// ---- Hierarchy view -------------------------------------------------------------

/** A Worker's transcript, for reading a Project's subagents from the app or from a supervisor. */
export interface WorkerContent {
  paneId: string;
  kind: string;
  status: AgentStatus;
  messages: ChatMessage[] | null;
  /** Terminal text when no structured transcript can be read. */
  terminal: string | null;
}

/** Events Shephrd adds to `/api/events`. */
export type ShephrdEvent =
  | { type: 'workspace-agent'; agent: WorkspaceAgentState }
  /** The Supervisor's status or state changed (supervisor.ts); its chat is on `messages` for pane `agent:supervisor`. */
  | SupervisorEvent
  /** Prod watch's sources or anomalies changed (prodwatch.ts). */
  | ProdWatchEvent
  /**
   * `items` is the visible list (badges and pushes count it). `snoozed` is the Workspace's snoozed cards, each with
   * `snooze` set, for the "Snoozed (n)" row; absent from older servers. `quiet` names cards that came back because you
   * unsnoozed them yourself, so no notification is sent for them. `cleared` is the Workspace's recently auto-dismissed
   * cards (merged PRs, ended requests), newest first, for the "Cleared (n)" history row; absent from older servers. `recovering` is the cards an agent
   * is fixing or that wait on checks (`AttentionItem.recovery`): out of `items`, so no badge or push; absent from older servers.
   */
  | { type: 'attention'; workspaceId: string; items: AttentionItem[]; snoozed?: AttentionItem[]; quiet?: string[]; cleared?: AttentionCleared[]; recovering?: AttentionItem[] }
  | { type: 'request'; request: RequestRecord }
  | { type: 'plan'; plan: ProjectPlan }
  | { type: 'meetings'; meetings: Meeting[] }
  | { type: 'alignment'; alignment: Alignment }
  /** A playbook changed (global when `workspaceId` is null): re-fetch `GET /api/playbook`. */
  | { type: 'playbook'; workspaceId: string | null }
  /** An artifact was published or republished (artifacts.ts): upsert it by id. */
  | { type: 'artifact'; artifact: Artifact }
  /** One Workspace's standup changed (a regeneration finished): replaces that Workspace's card (`standups` holds it, or is empty when it has none). */
  | { type: 'standups'; workspaceId: string; standups: Standup[] }
  /** The Overview's Slack summary changed (a refresh finished, or started: `summary.refreshing`). Replaces it whole. */
  | { type: 'slack-summary'; summary: SlackSummary }
  | { type: 'action-items'; summary: ActionItemsSummary }
  /** A Needs-you card appeared for the first time (server `notify/notifier.ts`): the Mac posts a notification for it. */
  | { type: 'notify'; notification: AttentionNotification }
  /** The load guard's reading changed (level, pauses, queue, or the numbers moved): replaces `GET /api/system/load` whole. */
  | { type: 'load'; load: SystemLoad };

// ---- Workspace agent (Claude Agent SDK, one per Workspace) ---------------------------

/** A question the Workspace agent is waiting on you for: a tool approval (closing a session with unsaved work, a shell command). */
export interface AgentApproval {
  id: string;
  question: string;
  /** Extra context: the Close check's findings, the command. */
  detail: string | null;
  options: { key: string; label: string; description: string | null }[];
}

export const QUEUED_TEXT_MAX = 400;
export const QUEUE_LIST_MAX = 50;

/** One input waiting in the Workspace agent's inbox. */
export interface QueuedInput {
  id: string;
  kind: 'message' | 'report' | 'reminder' | 'supervisor' | 'prodwatch';
  /** Redacted, cut to `QUEUED_TEXT_MAX`. */
  text: string;
  at: number;
  /**
   * Your message was steered into the turn that is running: the agent reads it at the next step of that turn and both end
   * together. Only on eve, the one harness that says so; absent everywhere else, which says nothing about the others.
   */
  joined?: true;
}

/** The Workspace agent of one Workspace: a headless Claude Code session the Shephrd server runs. */
export interface WorkspaceAgentState {
  workspaceId: string;
  /**
   * The harness it runs on (`OrchestratorHarness`: claude, codex, devin, eve): the one it was started on while it runs,
   * else the one it will start on. Drawn as the harness mark beside "Workspace agent".
   */
  harness: OrchestratorHarness;
  /** Claude Code session id once it has started; its transcript is read like any Claude agent's. */
  sessionId: string | null;
  status: 'off' | 'starting' | 'idle' | 'working' | 'waiting' | 'error';
  approval: AgentApproval | null;
  /** Inputs (your messages and Session reports) queued for its turns, the one in flight included. */
  queued: number;
  /**
   * What `queued` counts: a label and a short preview each (text capped at `QUEUED_TEXT_MAX`, the list at the first
   * `QUEUE_LIST_MAX`, so `queued` may be larger and the ones left out are the newest). Read-only: the agent's inbox has
   * no way to take one back out. In the order the server expects them to run: arrival order, except that on the Claude
   * (SDK) and eve harnesses your message goes ahead of the reports still waiting. A best guess: the harness can fold a
   * message into the running turn or batch inputs, so the first entry is not guaranteed to be the one in flight. eve
   * says which messages joined the running turn (`QueuedInput.joined`); they count in `queued` until it ends.
   */
  queue: QueuedInput[];
  error: string | null;
  /**
   * A non-fatal notice the agent keeps showing while it applies (the Supervisor: "claude-fable-5-2 was rejected, running on
   * the default model"). Absent or null = none. Unlike `error` a finished turn does not clear it; the next start does.
   */
  warning?: string | null;
  lastActivityAt: number;
  /**
   * Where it is on a changed config (Settings → General → Agents): absent from older servers. See `AgentConfigState`.
   */
  config?: AgentConfigState;
}

/**
 * A Workspace agent's move onto a changed orchestrator config (docs/plans/live-agent-config.md). It switches by itself at
 * a turn boundary, so `switching` is the only live state: `waitingOn` says what it is waiting for (`turn`: the running
 * turn or queued input; `approval`: an open Needs-you card), `stalled` that it has waited past the drain timeout (it is
 * never forced). `failed` means the new config did not start and the agent is back on the last good one: `error` says why.
 */
export interface AgentConfigState {
  phase: 'current' | 'switching' | 'failed';
  waitingOn?: 'turn' | 'approval';
  stalled?: boolean;
  error?: string;
  /**
   * An earlier good config exists (`POST /api/orchestrator/revert`). The app offers Revert when the agent errors after a
   * switch that had worked: it never reverts on its own.
   */
  revertable?: true;
  /** Epoch ms the phase began. */
  since: number;
}

/**
 * The Supervisor's own harness (`<dataDir>/supervisor-harness.json`, server `supervisor/harness.ts`), separate from the
 * Workspace agents' `OrchestratorHarness`: eve is not offered (it reads its instructions from a Workspace route).
 */
export type SupervisorHarness = 'claude' | 'codex' | 'devin';

/** `GET`/`PUT /api/supervisor/harness`: same shape as `OrchestratorHarnessStatus`, without eve. */
export interface SupervisorHarnessStatus {
  /** `sdk` exactly when harness is `claude`; Codex and Devin run on `acpx`. */
  driver: 'sdk' | 'acpx';
  harness: SupervisorHarness;
  /** The model in effect (default `claude-fable-5-2` on Claude); null on acpx = the harness's own default. */
  model: string | null;
  /** What `model` falls back to when cleared, when the server knows it (Claude: `claude-fable-5-2`). */
  defaultModel?: string | null;
}

/** `PUT /api/supervisor/harness` body: a PATCH, each field absent (untouched), null (back to the default) or a value. */
export interface SupervisorHarnessUpdate {
  driver?: 'sdk' | 'acpx' | null;
  harness?: SupervisorHarness | null;
  model?: string | null;
}

/** Whose turn it is in a Project or Session. See `Orchestrator.phase`. */
export type SessionPhase = 'needs-you' | 'working' | 'handed-off' | 'ready-for-review' | 'idle';

/** Whether a piece of work is a feature or a bug fix. The Workspace agent classifies every new request. */
export type WorkKind = 'feature' | 'bug';

/**
 * How an incoming request is routed, decided once before any Session is spawned (server `workspace-agent/triage.ts`):
 * `direct` = small, cosmetic or single-surface, straight to one Session; `planned` = non-trivial, multi-part or
 * ambiguous, so fleet-planner produces the plan first and only then does anything execute.
 */
export type TriageClass = 'direct' | 'planned';

/** The recorded triage decision of a request (`RequestRecord.triage`): visible, testable, never only in an agent's head. */
export interface TriageDecision {
  class: TriageClass;
  /** One line: why. */
  reason: string;
  /** `model`: a cheap-model call decided; `heuristic`: the deterministic fallback (model unavailable or unusable). */
  source: 'model' | 'heuristic';
  requestId: string;
  at: number;
}

/** `draft` (delivered, not approved) → `approved` (the user approved the plan) → `dispatched` (execution started) → `done`. */
export type PlanStatus = 'draft' | 'approved' | 'dispatched' | 'done';

/** One plan fleet-planner produced, in the plan registry (server `workspace-agent/plans.ts`): where it lives and what it covers. */
export interface PlanRecord {
  id: string;
  workspaceId: string;
  /** The ledger request it answers. */
  requestId: string;
  title: string;
  status: PlanStatus;
  /** The published artifact (`art-…`), when it was delivered as one. */
  artifactId: string | null;
  /** A repo path (e.g. `docs/plans/x.md`), when the plan lives in a file. */
  path: string | null;
  /** The tickets it slices into (tracker ids or `t1`…); empty for a single-ticket plan. */
  tickets: string[];
  createdAt: number;
  updatedAt: number;
}

/**
 * What a Session ends in, declared when it is spawned (`spawn_session {outcome}`); everything downstream follows from it
 * (its brief, when it counts as done, the health check's nudges, its "Needs you" card). A closed set:
 *
 * - `pr`: a code change. Done = its PR merged (the default, and every Session from before outcomes).
 * - `plan`: a plan or design doc for the user to approve or reject. No PR. Done = the user approved it.
 * - `ops`: CLI/ops work (a TestFlight upload, a deploy, a cloud test, a cleanup). Done = the action completed and was
 *   verified, with the result recorded (a link, a version). No PR unless it also needed a code change.
 * - `answer`: research or a question. Done = the report or answer delivered.
 */
export type SessionOutcome = 'pr' | 'plan' | 'ops' | 'answer';

/**
 * A Session's non-PR result, from `report_to_workspace {status: 'delivered', …}` (a `pr` Session delivers its PR as
 * before). Which fields are set depends on `outcome`:
 *
 * - `plan`: `summary` plus `artifactId` (an `art-…` it published) and/or `path` (a markdown file in its checkout).
 * - `ops`: `summary` and `details` (version, build number, what was verified), `link` (a TestFlight or deploy URL)
 *   when there is one; `command` when the last step is the user's to run (then it isn't verified yet).
 * - `answer`: `summary` (the answer itself) and optionally `artifactId` for a longer report.
 */
export interface OutcomeDelivery {
  outcome: Exclude<SessionOutcome, 'pr'>;
  summary: string;
  /**
   * The card's text as the Session wrote it (`report_to_workspace` `headline`): one or two short plain sentences, at
   * most 140 characters, no IDs or hashes. The card shows it and keeps `summary` / `details` under Details.
   */
  headline?: string | null;
  artifactId?: string | null;
  path?: string | null;
  link?: string | null;
  details?: string | null;
  command?: string | null;
  /** QA screenshots and recordings it sent with the delivery. */
  media?: AttentionMedia[] | null;
  /** The Session that delivered it (tab id). */
  orchestratorId: string | null;
  deliveredAt: number;
  /** Characters of `summary` / `details` dropped over the 20,000-character caps (cut at a line, marked `[truncated N chars]`); absent when nothing was. */
  truncatedChars?: number | null;
}

/**
 * What the user said about a delivery, from its "Needs you" card (`POST /attention/outcome`).
 * `approve` / `request-changes` (plan), `done` / `retry` (ops), `acknowledge` (answer: "Got it"); which ones each
 * outcome offers is `OUTCOME_DECISIONS` (outcomes.ts). An ops delivery that hands the user a step (`command`) offers
 * `approve-step` (go ahead and do it: an explicit, logged approval) / `not-now` instead (`opsDecisions`).
 */
export type OutcomeDecisionKind = 'approve' | 'request-changes' | 'done' | 'retry' | 'acknowledge' | 'approve-step' | 'not-now';


export interface OutcomeDecision {
  kind: OutcomeDecisionKind;
  /** Request changes / retry: what to change, in the user's words. */
  note: string | null;
  at: number;
  /** Who decided: always the signed-in user (`user`); a button press, never an agent. Logged with `at` for `approve-step`. */
  by?: 'user';
}

/**
 * `GET /attention/pr-status?id=`: the card again, with its PR read fresh from GitHub (at most ~15 s old, one read per PR
 * at a time). Every other card with the same PR is updated too, and the lists that changed are pushed as SSE `attention`.
 */
export interface AttentionPrStatus {
  item: AttentionItem;
}

/**
 * A refused or failed Merge (`POST /attention/merge`, 400): `error` is one short plain line for the card ("Can't merge:
 * it conflicts with main"); `detail` is what `gh` said, for a Details disclosure only; `item` is the card with its PR
 * read again right after the failure (null when the card is gone).
 */
export interface AttentionMergeError {
  error: string;
  detail: string | null;
  item: AttentionItem | null;
  /** The recovery this failure is in (`AttentionItem.recovery.id`): the card says it, so no error line and no Retry. Null: show `error`. */
  recoveryId?: string | null;
}

/**
 * A snoozed card (`AttentionItem.snooze`): hidden from "Needs you", badges and pushes until `until` (epoch ms), or until
 * the thing behind it changes (a new report or question from its Session, its PR's state, checks or review, or you
 * message the Session), whichever comes first. Then it comes back with one notification.
 */
export interface AttentionSnooze {
  until: number;
  /** When it was snoozed. */
  at: number;
}

/**
 * A card the server took off "Needs you" by itself (`attention_cleared`), kept as history so nothing is lost: its PR
 * merged or closed (every PR it covers, for a card that covers several), its request was done or cancelled, or a
 * feedback card's fix landed (`merged` / `request-done`) or it was triaged invalid / duplicate (`triaged`), or the
 * Workspace agent resolved it with its `resolve_card` tool (`resolved`, its reason in `note`). Newest first in
 * the `attention` event's `cleared` and `GET /workspaces/:id/attention/cleared`; kept 7 days, at most 50 per Workspace.
 */
export interface AttentionCleared {
  /** The card's id (`AttentionItem.id`). */
  id: string;
  workspaceId: string;
  kind: AttentionItem['kind'];
  title: string;
  /** One short line for the history row: "Merged #155 · auto-dismissed", "Request cancelled · auto-dismissed". */
  label: string;
  reason: 'merged' | 'closed' | 'request-done' | 'request-cancelled' | 'superseded' | 'triaged' | 'resolved' | 'approved' | 'declined';
  /** `resolved`: the Workspace agent's reason, in full (the label carries a short version). `approved` / `declined`: the step's exact command. */
  note?: string | null;
  /** `superseded`: the card that replaced it (server card-dedupe.ts), e.g. `ask:req_…`. */
  supersededBy?: string | null;
  /** The PRs the card covered, merged or closed (empty for a request that ended or a triaged feedback card). */
  prs: { url: string; number: number | null; repo: string | null; title: string }[];
  /** The Session tab the card was about, when it had one (it may be closed now). */
  orchestratorId: string | null;
  requestId: string | null;
  /** When it was cleared. */
  at: number;
}

/** `POST /attention/snooze {id, until}`: snooze a card until `until` (epoch ms, in the future, at most 30 days out). */
export interface AttentionSnoozeRequest {
  id: string;
  until: number;
}

/** `POST /attention/snooze` and `POST /attention/unsnooze` answer this. */
export interface AttentionSnoozeResult {
  ok: true;
  /** The snooze now in force, or null after an unsnooze. */
  snooze: AttentionSnooze | null;
}

/** What "Fix conflicts" / "Fix checks" asks the card's Session to fix (`POST /attention/fix`). */
export type AttentionFixProblem = 'conflicts' | 'checks';

/**
 * `POST /attention/fix {id, problem}`: the card's Session is asked to fix its PR (bring the base in and resolve, or make
 * the checks green), and to report when it is mergeable. A closed Session is reopened first and gets the message when
 * its agent is ready. → `{ok, sentTo, reopened}`.
 */
export interface AttentionFixResult {
  ok: true;
  /** The tab the message went to (the reopened one's new tab when `reopened`). */
  sentTo: string;
  reopened: boolean;
}

/** `POST /attention/outcome`: decide on a plan/ops/answer card. */
export interface OutcomeDecisionRequest {
  /** The attention item id (`outcome:<requestId>`). */
  id: string;
  decision: OutcomeDecisionKind;
  note?: string | null;
}

/**
 * What makes a Project a spawned Session, stamped `shephrd_parent` on its pane: either a tab in its Workspace's own herdr
 * workspace (`inTab`, the default now; its Claude Code runs in a git worktree, or in the primary checkout when the repo
 * has no commits yet), or an older Session opened as its own herdr worktree workspace.
 */
export interface SessionInfo {
  /** The herdr workspace holding the Session's tab: the parent Workspace itself when `inTab`. */
  herdrWorkspaceId: string;
  branch: string | null;
  path: string;
  requestId: string | null;
  /** A tab in the parent Workspace (closing it closes only the tab and removes its worktree). */
  inTab?: boolean;
  /** Feature or bug, as the Workspace agent classified it; null for Sessions from before classification. */
  kind?: WorkKind | null;
  /** What it ends in (`shephrd_outcome` stamp); absent for Sessions from before outcomes, which are `pr`. */
  outcome?: SessionOutcome | null;
  /** Set when the Session runs in a cloud box instead of a local worktree (☁︎ in the app). Absent for local Sessions. */
  cloud?: CloudSessionInfo;
  /** Why it runs where it does (`shephrd_runner_reason` stamp) and who decided (`shephrd_runner_by`); absent on Sessions from before M7. */
  runnerReason?: string | null;
  runnerBy?: RunnerChosenBy | null;
  /** The reason as a fixed code (`shephrd_runner_code` stamp, `RUNNER_CODES`); absent on Sessions from before runner order was enforced. */
  runnerCode?: RunnerCode | null;
  /** Its name in 2–4 words ("Image viewer"), as the Workspace agent gave it or Shephrd shortened the title (`shephrd_short_name` stamp); absent on Sessions from before short names. */
  shortName?: string | null;
}

/**
 * What Shephrd remembers of a Session by tab id after the tab closes (`GET /api/session-records`, server/src/store/
 * session-records.ts): the chat's Session rows name it from this once it has left live state.
 */
export interface SessionRecord {
  /** The tab id it had (`w1:t64`). */
  id: string;
  workspaceId: string;
  title: string;
  /** 2–4 words. */
  shortName: string;
  branch: string | null;
  requestId: string | null;
  /** Set once closed: its `ClosedSession` id (`cs_…`), when, and the PRs it ended with. */
  closedId: string | null;
  closedAt: number | null;
  prs: { url: string; number: number | null; title: string | null }[];
  openedAt: number;
}

/** Where a Session runs: `local` (a git worktree on this Mac, the default) or `cloud` (its own sandbox box). */
export type SessionRunner = 'local' | 'cloud';

/** A Workspace's pinned runner for new Sessions: `auto` keeps the default rules (Instabox on → a box when it can). */
export type RunnerPin = 'auto' | 'local' | 'cloud';

/** Who decided where a Session or Worker runs: the Workspace agent (with a reason), the Workspace's pin, a server safe fallback, or the global Instabox default. */
/** `user`: the user moved a queued local launch to a box (the local-agent limit's queue). */
export type RunnerChosenBy = 'workspace-agent' | 'workspace-default' | 'server-fallback' | 'global-default' | 'user';

/**
 * Where a Session/Project and its Workers run (`Orchestrator.execution`): the indicator in the Session tab. Built from
 * the pane stamps (`shephrd_runner`, `shephrd_box`, `shephrd_runner_note`), plus NoMac's state from the server.
 */
export interface ExecutionInfo {
  /** Where the Session itself runs. */
  runner: SessionRunner;
  /** Its Instabox box id when `runner` is `cloud`. */
  box: string | null;
  /** Where its live Workers run: counts, and the box ids of the cloud ones. */
  workers: { cloud: number; local: number; boxes: string[] };
  /** Why something runs locally when Instabox is the default (the first Worker's fallback note), else null. */
  localReason: string | null;
  /** Why the Session itself runs where it does, one line (e.g. "needs this machine: uses the Simulator"); null/absent on older Sessions. */
  reason?: string | null;
  /** Who chose it; null/absent on older Sessions. */
  chosenBy?: RunnerChosenBy | null;
  /** The reason as a fixed code; null/absent on older Sessions. */
  code?: RunnerCode | null;
  /** NoMac (cloud Macs for Swift builds): null when it isn't set up on this server. */
  nomac: NomacInfo | null;
}

/** NoMac's state on the server: whether it is signed in, and whether a cloud Mac is running now. */
export interface NomacInfo {
  signedIn: boolean;
  /** A cloud Mac is running for this Workspace's folder. */
  active: boolean;
  /** The Mac's id when `active` and the CLI said it. */
  machine: string | null;
  /** Whether a cloud box gets NoMac too (an Instabox Secret is attached), so Swift work can run in boxes. */
  inBoxes: boolean;
}

/** A cloud Session's box, from its pane stamps (`shephrd_runner=cloud`, `shephrd_box`). */
export interface CloudSessionInfo {
  /** The provider's box id; the tab's pane runs `instabox ssh <box> -- tmux attach`. */
  box: string;
  provider: 'instabox';
  /**
   * Set while the tab is not attached to its box (the Mac slept or the network reset and its `instabox ssh` ended);
   * absent when attached. The box and its agent keep running through a drop. Server: `cloud/reattach.ts`.
   */
  link?: CloudLink;
  /** Where this Session's chat comes from and why it may be empty (`server/src/cloud/transcript.ts`). Absent before the first read. */
  chat?: CloudChatState;
}

/**
 * Why a cloud Session's chat shows what it shows. The chat is the box's own Claude transcript, read over exec
 * (`transcript`); only when that has nothing is it the mirror's last screen (`screen`) or empty (`none`).
 * `reason` is set unless messages are showing normally:
 * - `mirror-down`: the mirror dropped and Shephrd is reattaching (the link carries `attempt` and `nextAt`).
 * - `reading-failed`: the box did not answer the transcript read; the last messages stay on screen and the read retries.
 * - `no-transcript`: the box has no transcript yet (its Claude has not started a session).
 * - `box-paused` / `box-deleted`: the box is not running, so nothing is read.
 * - `idle-empty`: the box answers, the transcript exists and holds no messages.
 */
export type CloudChatReason = 'mirror-down' | 'reading-failed' | 'no-transcript' | 'box-paused' | 'box-deleted' | 'idle-empty';

export interface CloudChatState {
  source: 'transcript' | 'screen' | 'none';
  reason?: CloudChatReason;
  /** When the transcript was last read successfully (epoch ms). Only with `reading-failed`. */
  readAt?: number;
  /** When the cached mirror screen was taken (epoch ms), if one is kept. */
  screenAt?: number;
  /** Reads in a row that failed (0 when the last one worked) and when the next is due (epoch ms). */
  failures?: number;
  nextReadAt?: number;
}

/**
 * Why a cloud Session's tab is not attached to its box:
 * - `reconnecting`: the connection dropped and Shephrd is putting it back by itself (the box is running).
 * - `paused`: the box is paused or stopped, so nothing is retyped; a message to the Session wakes it.
 * - `deleted`: the box is gone (closed, or its 24-hour limit passed).
 * - `detached`: the connection dropped and Shephrd won't type into the tab (you typed or ran something there, or
 *   something in it is burning CPU). Reconnecting never gives up by itself while the box runs (backoff, no cap).
 *   `POST /agents/:paneId/reconnect` reattaches it. A tab connected to its box but to another tmux session than the
 *   agent's is `detached` too, and is never typed into.
 */
export type CloudLinkState = 'reconnecting' | 'paused' | 'deleted' | 'detached';

export interface CloudLink {
  state: CloudLinkState;
  /** One or two plain sentences for the Session's card: what happened and what to do. */
  detail: string;
  /** True for `detached`: the apps offer Reconnect. */
  canReconnect: boolean;
  /** When the tab entered this state (epoch ms). */
  since: number;
  /** How many reattach attempts Shephrd has made since the tab last recovered (0: none yet). */
  attempt?: number;
  /** When the next reattach attempt is due (epoch ms), while one is scheduled. */
  nextAt?: number;
  /**
   * True once several attempts in a row typed nothing because the tab's prompt can't be read (what the dropped
   * connection left on the screen): offer Reset tab, `POST /agents/:paneId/reconnect?fresh=1`, which clears the screen
   * and reconnects.
   */
  canReset?: boolean;
}

// ---- Media: QA screenshots and recordings on cards and in chat ------------------------------

/**
 * An image or video shown on a "Needs you" card (`AttentionItem.media`). `url` is either a remote `https://` URL
 * (loaded directly) or same-origin: `/api/media?path=<absolute path>` for a local file, or `/api/artifacts/<id>/<file>`
 * for an artifact's image. `GET /api/media` serves only image and video files under the data dir (Session worktrees
 * included) and `/tmp/claude-*` scratch dirs.
 */
export interface AttentionMedia {
  kind: 'image' | 'video';
  url: string;
  caption?: string | null;
  width?: number | null;
  height?: number | null;
  /** Where it came from: a `report_to_workspace` `media` entry, the PR body, or an artifact. */
  source?: 'report' | 'pr' | 'artifact' | null;
  /**
   * Set when the Session reported this file but the server couldn't save it (a cloud box's file it couldn't pull before
   * the box closed): the apps show this text instead of "Image no longer available". `url` then names nothing served.
   */
  unavailable?: string | null;
}

/**
 * One `media` entry on `report_to_workspace` (and so on an outcome delivery): a `path` in the agent's checkout or
 * scratch dir, or an `https://` `url`. A local file is copied into the data dir, so it outlives the worktree.
 */
export interface MediaInput {
  kind?: 'image' | 'video';
  url?: string;
  path?: string;
  caption?: string;
  width?: number;
  height?: number;
}

// ---- Chat attachments: images sent with a message --------------------------------------------

/**
 * `POST /api/workspaces/:id/uploads` (raw bytes, `Content-Type` image/png, jpeg, heic or webp, at most 15 MB): the
 * stored, cleaned copy. HEIC arrives as JPEG and WebP as PNG, with no Exif/XMP/IPTC or PNG text (so no location).
 * `path` is absolute on the Mac, under `<dataDir>/uploads/<workspaceId>/`; `url` is its `/api/media?path=` URL.
 * Also `text/plain` (valid UTF-8, the same 15 MB): the Mac composer's large pastes, stored as they are in a `.txt` the
 * agent reads by `path`. `/api/media` never serves one, so its `url` is empty, and `width`/`height` are null.
 */
export interface UploadedImage {
  id: string;
  path: string;
  url: string;
  contentType: 'image/png' | 'image/jpeg' | 'text/plain' | 'application/pdf';
  bytes: number;
  width: number | null;
  height: number | null;
}

/**
 * `POST /api/workspaces/:id/agent/messages`, and the same body for `POST /api/sessions/:id/messages`. `attachments` are
 * `UploadedImage.path`s from that Workspace's uploads (the Session's Workspace, for a Session; at most 5); the agent gets
 * each on its own line after the text. `text` may be empty when there are attachments.
 */
export interface WorkspaceAgentMessageRequest {
  text: string;
  attachments?: string[];
  /** Canvases or nodes attached from the composer (`CanvasChip`, packages/shared/src/canvases.ts): at most 5; a value that is not a list is a 400. Swift: `WorkspaceAgentMessageRequest.canvasChips`. */
  canvasChips?: CanvasChip[];
  /**
   * The app's own id for this message (a UUID made when you press send), sent again on Retry: a repeat of an id the
   * server already took (for an hour) is not sent twice and answers `duplicate: true`. Also on `POST /api/ideas/:id/messages`.
   */
  clientId?: string;
}

/** What a message route answers: `duplicate` when `clientId` was already sent (a Retry of a message that arrived). */
export interface MessageSendResult {
  ok: true;
  duplicate?: boolean;
  /** `supervisor`: a typed reply on a Needs-you card went to the Supervisor's chat instead of the card's agent (T6). */
  via?: 'supervisor';
}

// ---- Chat cards: questions answered, and decisions asked, in the Workspace agent's chat -----

/**
 * A PR, Session, artifact or link that a chat answer or decision mentions. The card shows each one as a chip. `url` is
 * set for `pr` and `link`, `id` for `session` (its tab id) and `artifact` (`art-…`).
 */
export interface ChatRef {
  kind: 'pr' | 'session' | 'artifact' | 'link';
  label: string;
  url?: string | null;
  id?: string | null;
}

/**
 * Where in an agent's chat a card was written, so the card can jump back to that message. `paneId` is the chat's pane:
 * `agent:<workspaceId>` for the headless Workspace agent, or a herdr Workspace agent's Lead pane. `messageId` is the
 * transcript message that holds the tool call. The server fills it in once the transcript has that message; until then
 * the app scrolls to the message closest to `at`.
 */
export interface ChatAnchor {
  paneId: string;
  at: number;
  messageId?: string | null;
  /**
   * The Session or Project tab whose chat it was asked in (null for the Workspace agent's own chat), so its card follows
   * that Session when it is reopened under a new tab, or opens its transcript once it is closed.
   */
  orchestratorId?: string | null;
}

/**
 * One quick-reply button on a decision card and under its chat message. `reply` is what the button sends in chat
 * (default: `label`). `recommended`: the agent's pick (at most one, always first), with its one-line reason in
 * `description`.
 */
export interface ChatChoice {
  key: string;
  label: string;
  reply?: string | null;
  description?: string | null;
  recommended?: boolean | null;
}

/**
 * A question from an agent's chat that became a ledger request (`RequestRecord.chat`): the Workspace agent's
 * `answer_question` / `ask_decision`, or a Session's `report_to_workspace` with `choices` (a `decision`; its
 * `anchor.paneId` is the Session's pane, so its buttons answer that Session).
 *
 * - `answer` (`answer_question`): the user asked something and the agent answered it with facts. The request has
 *   outcome `answer` and is delivered at once (`delivery.summary` is the short answer). Its card is the usual answer
 *   card, and "Got it" archives it.
 * - `decision` (`ask_decision`): the agent asked the user to decide something ("Merge #24?"). The request stays in
 *   `review` until the user picks a `choices` button or replies in chat. Its card reuses the `approval` kind.
 */
export interface ChatCard {
  kind: 'answer' | 'decision';
  question: string;
  refs: ChatRef[];
  anchor: ChatAnchor;
  /** `decision`: the quick replies, primary first. Empty when the choices aren't clear-cut (the user replies in chat). */
  choices?: ChatChoice[];
  /** `decision`: the context under the question, in a line or two. */
  context?: string | null;
  /** `decision`: the card's short text as the agent wrote it (`ask_decision` `headline`, ≤ 140 chars); `context` goes under Details. */
  headline?: string | null;
  /** `decision`: the `key` the user picked, or `reply` when they answered in their own words. */
  chosen?: string | null;
  /**
   * `decision`: the card that replaced this one (`ask:<id>` / `outcome:<id>`), when a newer card covered the same work
   * (server card-dedupe.ts). Its request is cancelled, but a pick that still arrives for it is recorded, never dropped.
   */
  supersededBy?: string | null;
}

/** `POST /api/mcp/answer` (the plugin's `answer_question`) and the headless agent's `answer_question` tool. */
export interface AnswerQuestionRequest {
  question: string;
  /** The answer in a few plain sentences (the card's summary). */
  answer: string;
  refs?: ChatRef[];
}

/** `POST /api/mcp/decision` (the plugin's `ask_decision`) and the headless agent's `ask_decision` tool. */
export interface AskDecisionRequest {
  question: string;
  context?: string | null;
  /** One or two short plain sentences a busy person can act on (≤ 140 chars); the card shows it over `context`. */
  headline?: string | null;
  /** Up to 4 quick replies, the recommended one first. Leave it empty when the answer is open-ended. */
  choices?: DecisionChoiceInput[];
  refs?: ChatRef[];
  /** Update this open card in place (`ask:<id>`) instead of adding one: the same question, asked again with news. */
  updates?: string | null;
  /** Open cards this one covers (`ask:…`, `outcome:…`, `done:…`): they are dismissed as "superseded by" the new card. */
  supersedes?: string[] | null;
}

/**
 * What happened to a card an agent raised (`ask_decision`, `report_to_workspace` with `choices` or `delivered`), after
 * the server checked the open cards for the same work (server card-dedupe.ts).
 * - `created`: a new card. `updated`: an open card for the same question was changed in place (`card` is that one).
 * - `superseded`: open cards the new one covers, dismissed into the Cleared history.
 * - `related`: open cards about the same work that were left alone (a different question): the agent may pass them
 *   as `supersedes` next time, or leave them.
 * - `answered`: related decisions the user already answered recently: act on that pick rather than ask again.
 */
export interface CardDedupeResult {
  outcome: 'created' | 'updated';
  card: string;
  superseded: { card: string; title: string; why: string }[];
  related: { card: string; title: string; why: string[] }[];
  answered: { card: string; question: string; chosen: string }[];
  /** Things the server could not do as asked (an `updates` card already answered…), in a line each. */
  notes: string[];
  /** One line for the agent: "updated card ask:req_1", "created card ask:req_2; superseded ask:req_1". */
  result: string;
}

/** One open Needs-you card as an agent sees it (`list_open_cards`, `GET /api/mcp/cards`). */
export interface OpenCardSummary {
  card: string;
  kind: AttentionItem['kind'];
  title: string;
  headline: string | null;
  /** The PRs it is about, `#152`. */
  prs: string[];
  /** The Session or Project tab it belongs to, by name, when it has one. */
  session: string | null;
  requestId: string | null;
  /** A decision's quick replies. */
  choices: string[];
  /** Who asked it: `workspace agent`, a Session's name, or null for a card the server built. */
  askedBy: string | null;
  at: number;
  /** Whether an agent may pass it as `updates` / `supersedes` (never a live prompt, a secret or a tool approval). */
  replaceable: boolean;
}

/**
 * A choice as an agent sends it (`ask_decision`, `report_to_workspace` `choices`). `recommended` marks the agent's pick
 * (at most one; the server puts it first) and `description` is its one-line reason.
 */
export interface DecisionChoiceInput {
  label: string;
  reply?: string | null;
  description?: string | null;
  recommended?: boolean | null;
}

/**
 * A decision attached to the chat message that asked it (`ChatMessage.decision`), so the chat shows its choices as
 * buttons under the bubble. A button sends `Re: <question> (approval <card>) — <reply or label>` to the same chat,
 * which resolves the decision and its "Needs you" card; picking on the card resolves this one. `open` is false once it
 * was picked, answered in other words (`chosen: 'reply'`), or closed (`chosen: null`): the buttons collapse to the pick.
 */
export interface MessageDecision {
  requestId: string;
  /** The "Needs you" card id, `ask:<requestId>`: the tag a button's reply carries. */
  card: string;
  question: string;
  choices: ChatChoice[];
  chosen: string | null;
  open: boolean;
}

// ---- Ledger: request ↔ session ↔ PR ---------------------------------------------------

export interface RequestRecord {
  id: string;
  workspaceId: string;
  /** What you asked, in your words (as the Workspace agent summarised it). */
  text: string;
  /** The refined prompt it sent. */
  prompt: string | null;
  /** The advisory `## Context Shephrd found` block appended to the Session's first brief (prompt enrichment); absent when none was added. */
  enrichment?: string | null;
  /** Feature or bug, when the Workspace agent classified it (every request that spawned a Session). */
  kind?: WorkKind | null;
  /** What its Session ends in; absent (= `pr`) for requests from before outcomes. */
  outcome?: SessionOutcome | null;
  /** The intake triage: direct or planned, and why. Absent on requests from before triage. */
  triage?: TriageDecision | null;
  /** The plan registered for it (`PlanRecord.id`), when it was planned. */
  planId?: string | null;
  /**
   * Triage put a plan step in front of this request's `pr` Session: it delivers a plan for approval first, then builds.
   * `outcome` stays `pr` (done = its PR merged); approving the plan never closes the Session.
   */
  planFirst?: boolean | null;
  status: 'open' | 'in-progress' | 'review' | 'done' | 'cancelled';
  sessions: { orchestratorId: string; paneId: string; label: string }[];
  prs: { url: string; number: number | null; title: string | null }[];
  /** A plan/ops/answer Session's result (`report_to_workspace` `delivered`); the latest one wins. */
  delivery?: OutcomeDelivery | null;
  /** Every Session's own latest delivery on this request (one per `orchestratorId`, oldest first); `read_report` for a Session reads its entry. */
  deliveries?: OutcomeDelivery[] | null;
  /** The user's call on `delivery`, from its card. Cleared by a new delivery. */
  decision?: OutcomeDecision | null;
  /** Set when the request came from the Workspace agent's chat (`answer_question`, `ask_decision`), with no Session. */
  chat?: ChatCard | null;
  /** QA media its Session sent with `report_to_workspace` (`media`), newest last, at most 20. */
  media?: AttentionMedia[] | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * What a memory entry is. The first six are raw events Shephrd records as they happen; the last four are durable
 * memories distilled from them (server `memory/distil.ts`): your preferences, decisions, project facts and delivered
 * outcomes. Durable kinds decay far slower and rank higher.
 */
export type MemoryKind = 'request' | 'report' | 'pr' | 'plan' | 'reply' | 'note' | 'preference' | 'decision' | 'fact' | 'outcome';

/**
 * One hit from local recall: hybrid search (SQLite FTS5 BM25 plus local vectors) over requests, reports, PRs, plans,
 * Session replies and distilled memories, weighted by recency and importance. Local only; nothing leaves the Mac.
 */
export interface MemoryHit {
  kind: MemoryKind;
  ref: string;
  workspaceId: string;
  text: string;
  ts: number;
  /** Final rank score (relevance × recency × importance); higher is better. Comparable within one result list only. */
  score: number;
  /** 0–1: how much this memory matters regardless of the query (distilled preferences ≈ 0.85, routine reports ≈ 0.35). */
  importance?: number;
}

/** One stored memory, as Settings → Memory lists it (`GET /memory`). */
export interface MemoryEntry {
  id: number;
  kind: MemoryKind;
  /** '' = a global memory, seen from every Workspace. */
  workspaceId: string;
  /** What it came from: a request, Session or playbook change id, or a PR URL. */
  ref: string;
  /** Redacted. */
  text: string;
  ts: number;
  /** Old and never used: still searchable at a discount, never put into an agent's context by itself. */
  stale: boolean;
  /** Older memories merged into this one. They go with it. */
  folded: number;
}

/** `GET /memory?workspaceId=&kind=&q=&limit=&before=&stale=`: newest first. Pass `nextBefore` as `before` for the next page. */
export interface MemoryPage {
  entries: MemoryEntry[];
  nextBefore: string | null;
  /** Every memory that matches the filters, not just this page. */
  total: number;
}

/** `DELETE /memory/:id`: the ids that are gone, the memories merged into it and any with the same wording included. */
export interface MemoryDeleteResult {
  removed: number[];
}

// ---- Needs you (attention feed, the right column of the Workspace agent tab) -----------

export interface AttentionPr {
  url: string;
  number: number | null;
  /** `owner/repo`. */
  repo: string | null;
  title: string;
  additions: number | null;
  deletions: number | null;
  author: string | null;
  state: 'open' | 'draft' | 'merged' | 'closed';
  /** `passing` | `failing` | `pending` | null when there are no checks. */
  checks: 'passing' | 'failing' | 'pending' | null;
  reviewDecision: string | null;
  mergeable: boolean | null;
  /**
   * GitHub's `mergeStateStatus`, as read: `CLEAN`, `DIRTY` (conflicts), `BEHIND`, `BLOCKED` (branch rules, e.g. a
   * required review), `UNSTABLE` (non-required checks failing), `DRAFT`, `HAS_HOOKS`, `UNKNOWN`. Null when not read.
   */
  mergeState?: string | null;
  /** When the server last read this from GitHub, ms epoch (`GET /attention/pr-status?id=` reads it again when stale). */
  readAt?: number | null;
  /** The branch it merges into (`main`). */
  base?: string | null;
  /** The branch it merges from. */
  head?: string | null;
  /** Checks by outcome, or null when there are no checks. `checks` is the summary of these. */
  checkCounts?: { passing: number; failing: number; pending: number } | null;
  /** Last update on GitHub, ms epoch. */
  updatedAt?: number | null;
  /** The head commit when it was read. */
  headSha?: string | null;
}

/**
 * One pull request a Workspace's Sessions raised, open or merged (`GET /workspaces/:id/pull-requests`, also on the LAN):
 * the "Pull requests" section in the Mac's right column and the iPhone's Pull requests list. Read from GitHub through the
 * server's cached `gh pr view` (open PRs ≤ 90 s old, settled ones ≤ 10 min), never by the apps.
 */
export interface SessionPr {
  url: string;
  number: number | null;
  repo: string | null;
  title: string;
  state: AttentionPr['state'];
  checks: AttentionPr['checks'];
  /** Open, not a draft, no conflicts, checks green (none running or failing), approved or no review required, up to date: Merge would go through. */
  ready: boolean;
  /** Why an open PR isn't ready, in a few words ("checks failing", "conflicts", "needs review"); null when `ready` or settled. */
  blocker: string | null;
  additions: number | null;
  deletions: number | null;
  /** The Session that raised it (its tab id is null once the tab is closed) and its name. */
  session: { orchestratorId: string | null; name: string; requestId: string | null };
  /** The Worker's topic when one of the Session's Workers raised it; null for the Session's own PRs. */
  worker: string | null;
  /** When it merged, ms epoch; null unless merged and known. */
  mergedAt: number | null;
  /** Last update on GitHub, ms epoch. */
  updatedAt: number | null;
  /** GitHub's review decision (`APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`) or null. Absent from older servers. */
  reviewDecision?: string | null;
  /** GitHub's `mergeable` (false: conflicts; null: not worked out). Absent from servers before the PR actions. */
  mergeable?: boolean | null;
  /** GitHub's `mergeStateStatus` (`CLEAN`, `DIRTY`, `BEHIND`, `BLOCKED`, …), when read. */
  mergeState?: string | null;
  /** The branch it merges into. */
  base?: string | null;
  /** The head commit when it was read: the PR actions pin a Merge or Update branch to it. */
  headSha?: string | null;
  /** The buttons the row offers in place (server `pr-ctas.ts`, state plus your per-PR pins and hides). Absent from older servers. */
  ctas?: PrCta[];
  /** What the PR-ready routine is doing about it ("Fixing: Mirror reattach asked 12m ago"); null or absent when nothing. */
  sweep?: PrSweepLine | null;
}

/**
 * One PR of the Workspace's repo that no Session here raised: an open (or draft) one, or one merged or closed in the last
 * 14 days. The Pull requests section's repo rows, and a row of the orchestrators' `pr_list` tool. Read with cached
 * `gh pr list` calls per repo (server `workspace-agent/repo-prs.ts`).
 */
export interface RepoPr {
  url: string;
  number: number;
  /** `owner/repo`. */
  repo: string | null;
  title: string;
  author: string | null;
  /** `open` / `draft`, or `merged` / `closed` for the recent rows (and `pr_list`'s `state` filter). */
  state: AttentionPr['state'];
  checks: AttentionPr['checks'];
  /** `false` when it conflicts with its base, null when GitHub hasn't worked it out. */
  mergeable: boolean | null;
  /** GitHub's review decision: `APPROVED`, `CHANGES_REQUESTED`, `REVIEW_REQUIRED`, or null (no review required). */
  reviewDecision: string | null;
  /** Merge would go through (the same rule as `SessionPr.ready`). */
  ready: boolean;
  /** Why an open PR isn't ready, in a few words; null when `ready` or settled. */
  blocker: string | null;
  additions: number | null;
  deletions: number | null;
  /** The branch it merges from, so an orchestrator can match it to a Session's branch. */
  head: string | null;
  /** When it was opened, ms epoch. */
  createdAt: number | null;
  /** Last update on GitHub, ms epoch. */
  updatedAt: number | null;
  /** When it merged, ms epoch; null unless merged (and absent from servers before the recent rows). */
  mergedAt?: number | null;
  /** When it was closed or merged, ms epoch; null while open. */
  closedAt?: number | null;
  /** GitHub's `mergeStateStatus`, when read (open rows). */
  mergeState?: string | null;
  /** The branch it merges into. */
  base?: string | null;
  /** The head commit (open rows): the PR actions pin a Merge or Update branch to it. */
  headSha?: string | null;
  /** The buttons the row offers in place (see `SessionPr.ctas`). */
  ctas?: PrCta[];
  /** What the PR-ready routine is doing about it, if anything. */
  sweep?: PrSweepLine | null;
}

// ---- PR row actions (server workspace-agent/pr-ctas.ts, pr-actions.ts; docs/API.md "PR actions") ----

/**
 * A button a PR row offers in place. `open` and `open-github` are the app's own (the viewer, the browser); every other
 * one is `POST /workspaces/:id/pull-requests/:number/actions` and is checked again on the server against the PR as read
 * then, so a button the PR no longer allows is refused (409) whatever the app showed.
 */
export type PrCtaId =
  | 'merge' | 'open' | 'review' | 'fix-checks' | 'fix-conflicts' | 'address-review'
  | 'update-branch' | 'rerun' | 'mark-ready' | 'close' | 'open-github';

export interface PrCta {
  id: PrCtaId;
  /** Button text: "Merge", "Fix conflicts", "Close (inactive 21d)". */
  label: string;
  /** The one filled button of the row (at most one). */
  primary?: boolean;
  /** Ask before running it, with this line ("Squash-merge #519 into main?"). Merge and Close always ask. */
  confirm?: string | null;
  /** A button you pinned that the PR's state doesn't allow now: why, shown greyed with this as its help. */
  disabled?: string | null;
}

/** Your per-PR changes to the row's buttons: pinned ones always show (greyed when the state forbids them), hidden ones never. */
export interface PrCtaPrefs {
  pinned: PrCtaId[];
  hidden: PrCtaId[];
}

/** One line under a PR row saying what Shephrd is doing about it. */
export interface PrSweepLine {
  text: string;
  tone: 'info' | 'working' | 'warning';
  at: number;
}

/** `POST /workspaces/:id/pull-requests/:number/actions` (`?repo=` like the viewer). */
export interface PrActionRequest {
  action: PrCtaId;
  /** Merge and Update branch: the head the row showed; refused (409) when the PR moved since. */
  expectedHeadSha?: string | null;
}

/** The answer: one plain line saying what happened ("Merged #519.", "Closed #491; its branch is kept."), and the PR read again. */
export interface PrActionResult {
  ok: true;
  action: PrCtaId;
  message: string;
  /** The PR's state after the action, for the row (null when it couldn't be read again). */
  pr: AttentionPr | null;
  /** The Session a fix or review went to, when one did. */
  sentTo?: string | null;
}

/** `POST /workspaces/:id/pull-requests/refresh`: the list read again from GitHub (cache bypassed, at most every 20 s). */
export interface PrRefreshResult {
  prs: WorkspacePrs;
  /** False when the last forced read was under 20 s ago and its answer was reused. */
  fresh: boolean;
}

export interface WorkspacePrs {
  workspaceId: string;
  /**
   * The Session PRs: open ones first (newest update first), then merged and closed. At most 40 from the ledger, plans
   * and transcripts, plus any repo PR whose head branch is a tracked Session's (tagged with that Session).
   */
  prs: SessionPr[];
  /**
   * The rest of the repo, never a PR that is also in `prs`: every other open PR (newest update first, at most 60), then
   * every other PR merged or closed in the last 14 days (newest first, at most 100). Served from the server's cache so a
   * cold `gh pr list` never holds up `prs`: empty while the first read is out (`repoPrsPending`) or when the repo is unknown.
   * Absent from servers before it existed.
   */
  repoPrs?: RepoPr[];
  /** True while a repo read has not landed yet: ask again in a few seconds for `repoPrs`. */
  repoPrsPending?: boolean;
}

// ---- The Workspace's combined todo list -----------------------------------------------

/** A PR as the todo list draws its chip: number, link and the state/checks that pick its colour and icon. */
export interface TodoPr {
  number: number;
  url: string;
  state: AttentionPr['state'];
  checks: AttentionPr['checks'];
}

/** One open or done item of a Session's list, with the PR its title names (`#123` or a PR link) when the Workspace knows it. */
export interface WorkspaceTodoItem {
  id: string;
  title: string;
  status: 'pending' | 'in_progress' | 'done';
  /** Subtasks carry their parent's id; they are listed right after it. Null too when the parent is not in the same list. */
  parentId: string | null;
  pr: TodoPr | null;
}

/** One live Session's todos: its open items (in progress first), a `done` fold and the PRs it raised. */
export interface WorkspaceTodoGroup {
  orchestratorId: string;
  /** The Session's name (its title). */
  name: string;
  /** Open items: in progress, then pending, each oldest first. */
  items: WorkspaceTodoItem[];
  /** Finished items (declined ones are not listed), newest first, behind a "Done (N)" fold. */
  done: WorkspaceTodoItem[];
  /** The PRs the Session raised: open ones first, newest update first. */
  prs: TodoPr[];
}

/** A Needs-you card as a todo row: the same card (`AttentionItem.id`), so answering it anywhere clears it here. */
export interface WorkspaceTodoNeeds {
  /** `AttentionItem.id`. */
  id: string;
  kind: AttentionItem['kind'];
  title: string;
  at: number;
  orchestratorId: string | null;
  pr: TodoPr | null;
}

/** `GET /api/workspaces/:id/todos`: Needs-you rows first, then every live Session with a list, newest Session first. */
export interface WorkspaceTodos {
  workspaceId: string;
  needsYou: WorkspaceTodoNeeds[];
  sessions: WorkspaceTodoGroup[];
}

// ---- Closed Sessions: closing is reversible ----------------------------------------------

/**
 * Where a tracked Session stands (`AgentSessionRow.state`). `needs-you`: it waits on you (a question, a menu, a card);
 * `blocked`: its agent reports blocked otherwise. `done` and `closed` both stay in the list, struck out.
 */
export type AgentSessionState = 'queued' | 'running' | 'blocked' | 'needs-you' | 'done' | 'closed';

/** A PR chip on a tracker row, with the state last read from GitHub (null when no read has seen it yet). */
export interface AgentSessionPr {
  url: string;
  number: number | null;
  state: AttentionPr['state'] | null;
  /** `passing` | `failing` | `pending`; null when it has none or no read has seen it. */
  checks?: AttentionPr['checks'];
  /** Its title when a read has seen it. */
  title?: string | null;
}

/**
 * One row of the Workspace's Session history (server `workspace-agent/session-tracker.ts`): a Session the Workspace
 * agent started, or a Project opened by hand, live, closed or only in the request ledger. Nothing hides: archived and
 * closed Sessions are rows too. Newest first inside two groups: active (`queued`/`running`/`blocked`/`needs-you`), then
 * ended (`done`/`closed`).
 */
export interface AgentSessionRow {
  /** The Session's orchestrator (tab) id: the row key. A `queued` one has no tab yet: its queue record's id. */
  id: string;
  requestId: string | null;
  title: string;
  branch: string | null;
  state: AgentSessionState;
  outcome: SessionOutcome | null;
  /** Its PRs (request, last plan, opened ones; a closed Session's stored list), joined to the server's cached PR reads. */
  prs: AgentSessionPr[];
  /** The lead agent's harness (`claude`, `codex`, `opencode`, …); null when unknown (a queued spawn). */
  harness?: string | null;
  /**
   * ms: when its tab started (recorded at spawn), else its request's `createdAt`, else when Shephrd first saw the tab,
   * else when it was queued or closed.
   */
  startedAt: number;
  /** ms: when it finished or was closed; null while active. */
  endedAt: number | null;
  /** The `ClosedSession.id` to open its transcript with, when it was closed. */
  closedId: string | null;
  archived: boolean;
  /** Runs in its own cloud box. */
  cloud: boolean;
  /** Why it runs where it does, and the fixed code (`SessionInfo.runnerReason` / `runnerCode`); absent on closed rows and older Sessions. */
  runnerReason?: string | null;
  runnerCode?: RunnerCode | null;
}

/**
 * A Project or Session that was closed (by you, the Workspace agent, or automatically once its PR merged to main).
 * Closing never loses work: a worktree with uncommitted or unpushed changes stays on disk, and reopening starts the
 * same agent conversation again (`claude --resume`) in a new tab at the same folder.
 */
export interface ClosedSession {
  id: string;
  workspaceId: string;
  name: string;
  /** The tab it had (gone now). */
  orchestratorId: string;
  /** claude, opencode, ... */
  agentKind: string;
  /** The agent's own session id, resumed on reopen. */
  agentSessionId: string | null;
  cwd: string;
  /** `cloud`: it ran in its own box, so `cwd` is only the mirror tab's folder (the Workspace root), never a checkout to reopen in. */
  runner?: SessionRunner;
  branch: string | null;
  /** A git worktree (not the primary checkout). */
  isWorktree: boolean;
  /** The worktree stayed on disk because it had uncommitted or unpushed work. When false and `isWorktree`, reopening re-adds it from the branch. */
  worktreeKept: boolean;
  /** Why it stayed, e.g. "3 uncommitted files". */
  kept: string[];
  requestId: string | null;
  kind: WorkKind | null;
  prs: { url: string; number: number | null; state: AttentionPr['state'] }[];
  reason: string;
  /** Closed automatically (its PRs merged to main). */
  auto: boolean;
  closedAt: number;
  /** Its list item (closing counts as done), and the last plan it reported so its sub-todos still show. */
  completedAt?: number | null;
  archivedAt?: number | null;
  progress?: { done: number; total: number };
  plan?: ProjectPlan | null;
}

/** Where `POST /closed-sessions/:id/reopen` / `reopen_session` brought a Session back: its own new box, a git worktree on its branch, or its folder (a Project, or a repo with no commits). Never the primary checkout of a repo with commits. */
export interface ReopenResult {
  tabId: string;
  paneId: string;
  /** The agent's own conversation was resumed. False for a cloud Session (its box, and the conversation in it, went when it closed) and when none was saved. */
  resumed: boolean;
  where: 'cloud' | 'worktree' | 'folder';
  /** The folder it runs in; null in a box. */
  cwd: string | null;
  box?: string;
  branch: string | null;
  /** Why it did not come back where it was, or what is lost (a cloud Session reopened locally; no conversation). */
  warning: string | null;
}

/**
 * One thing that needs you, newest first. `blocked` and `approval` items come from live state and go away by themselves;
 * `pr` and `done` items stay until you act or dismiss them. `plan`, `ops` and `answer` are a Session's delivered
 * non-PR outcome (`delivery`), keyed `outcome:<requestId>`, and stay until you decide on them (`POST /attention/outcome`).
 * `system` cards come from the load guard (server/src/system/), scope `"system"` (`workspaceId` is `"system"`, id
 * `system:disk` / `system:simulators` / `system:orphan:<pgid>`): they go away when the condition clears or you dismiss
 * them. An orphan card also offers `stop` (`POST /system/orphans/stop`), the only thing that ever signals the process.
 * `report` cards are informational: a Session or Worker called `submit_feedback` because it was stuck, saw repeated
 * failures or hit something weird (server/src/workspace-agent/feedback.ts), keyed `feedback:<id>`; they stay until you
 * dismiss them, and their summary picks up the Workspace agent's triage verdict once it is in.
 */
export interface AttentionItem {
  /** Stable while the underlying thing is the same (dismissals key on it). */
  id: string;
  workspaceId: string;
  kind: 'approval' | 'blocked' | 'pr' | 'done' | 'plan' | 'ops' | 'answer' | 'system' | 'report';
  title: string;
  summary: string;
  at: number;
  /**
   * The live Session or Project tab the card is about, and its pane (`paneId`: its Lead, or the Worker that is blocked).
   * Checked against the fleet every time the list is served: a card never names a closed tab or a pane that is gone. A
   * Session reopened under a new tab id is followed to it (`closed_sessions.reopened_as`, then its request's sessions).
   */
  orchestratorId: string | null;
  paneId: string | null;
  /**
   * Set when the card's Session is closed and not reopened (`orchestratorId` and `paneId` are null then): the
   * `ClosedSession.id` whose transcript "Open" shows (`GET /closed-sessions/:id/content`) and that Reopen brings back.
   */
  closedId?: string | null;
  requestId: string | null;
  /**
   * The card's PR: a PR card's, a Session's open PR on its blocked or done card, or the first PR among a chat
   * decision's or answer's refs (in this Workspace's repo). Any card with one offers Merge (`mergeBlocker`).
   */
  pr: AttentionPr | null;
  /**
   * Set when the card has a `pr`: null when Merge is offered (`actions` has `merge`: open, not a draft, no conflicts,
   * checks not failing), else why not ("draft", "conflicts", "checks failing", "merged", "closed"), which the apps show
   * as a muted chip in place of the button (merge-gate.ts). "merged" / "closed": the card shows "✓ Merged" / "Closed"
   * and its `actions` always have `dismiss`; such a card stays (kept server side, `attention_settled`) until dismissed.
   * "conflicts": the card offers "Fix conflicts" (`POST /attention/fix`).
   */
  mergeBlocker?: string | null;
  /**
   * Only with `mergeBlocker` "checks failing": the owner's GitHub Actions can't start jobs (billing, spending limit, no
   * runner; actions-infra.ts), so the failure is not the code's. The apps offer "Merge anyway" behind a confirm
   * (`POST /attention/merge` `{anyway: true}`, the user's press approves the PR at the head shown, then the `merge_pr` gate decides). Absent otherwise.
   */
  mergeInfra?: boolean;
  /** For `blocked`/`approval`: the choices, answered via `/agents/:paneId/prompt/answer` or `/workspaces/:id/agent/approval`. */
  options: { key: string; label: string; description: string | null }[];
  /** `approve` … `acknowledge`: the outcome decisions this card offers (`OUTCOME_DECISIONS`, outcomes.ts). */
  actions: ('answer' | 'merge' | 'open' | 'close' | 'dismiss' | 'stop' | OutcomeDecisionKind)[];
  /** A `system:orphan:<pgid>` card's process group (its `stop` action signals it). Absent on other cards. */
  orphan?: OrphanProcess | null;
  /** `plan` / `ops` / `answer`: what the Session delivered. Absent on the other kinds. */
  delivery?: OutcomeDelivery | null;
  /**
   * Set on a card that came from the Workspace agent's chat: an `answer` (`answer_question`) or an `approval` that is a
   * decision (`ask_decision`, id `ask:<requestId>`, `options` are its choices). The card shows its refs and links back
   * to the message.
   */
  chat?: ChatCard | null;
  /**
   * Several chat answers from one burst, folded into one card (id `answers:<first requestId>`, newest first). "Got it"
   * on the card acknowledges every one of them. Absent on a single card.
   * Deprecated: the server no longer folds answers (each is its own `outcome:<requestId>` card with its own Got it), so
   * this is never set. Kept optional until the apps drop their group views.
   */
  group?: AttentionGroupEntry[] | null;
  /**
   * QA media for the card, at most 12: what its Session reported (`media`), the images and videos in its PR's body, and
   * the images in its delivered artifact. The apps show the first three as thumbnails, "+N", and a viewer.
   */
  media?: AttentionMedia[] | null;
  /** A `blocked` card for a hook-captured prompt (id `prompt:<id>`): answer it with `POST /api/prompts/:id/answer`. */
  prompt?: PendingPrompt | null;
  /**
   * A `blocked` card for an agent stuck on a terminal prompt read off its screen (`ScreenPrompt`): its question and
   * options, answered with `POST /api/screen-prompts/:id/answer`. On a Workspace's Lead or Worker (id `blocked:<pane>`)
   * and on an idea's agent (id `stuck:<ideaId>:<prompt id>`, in the Ideas scope).
   */
  screenPrompt?: ScreenPrompt | null;
  /**
   * A `blocked` card for an agent's `request_secret` (id `vault:<id>`): a secure paste field, answered with
   * `POST /api/secrets/:id/answer`. The value goes straight into `target` and never comes back on any wire.
   */
  secret?: SecretRequest | null;
  /**
   * Set on an idea card (ideas/pipeline.ts), which belongs to no Workspace: `workspaceId` is then `"ideas"` and the id
   * `idea:<ideaId>:<item>`. `options` are its choices, answered with `POST /api/ideas/:id/answer {item, choice, note?}`
   * (`actions` approve / request-changes / retry also work through `POST /attention/outcome`).
   */
  ideaId?: string | null;
  /**
   * The card's body: at most two short plain-English sentences (≤ 140 chars) saying what happened and what to decide
   * (card-text.ts). The agent's own `headline` when it sent one, else written once by Haiku and cached per card, else the
   * first sentence of `summary`. The apps show it over the key link and the buttons, and put `summary`, the delivery's
   * `details` and the rest under a collapsed "Details". Absent on a prompt or secret card (they have their own body).
   */
  headline?: string | null;
  /**
   * One short line (≤ 100 chars) for something the agent says it did not verify or the user must check or do ("Check the
   * TestFlight app for build 25."), shown as "⚠ Check: …" above the buttons. Null when there is nothing to check.
   */
  check?: string | null;
  /** Set only on a card in the snoozed list (SSE `attention` `snoozed`, `GET /workspaces/:id/attention/snoozed`). */
  snooze?: AttentionSnooze | null;
  /** True on a visible card that came back from a snooze because something new happened on it: show it as "New". */
  woke?: boolean;
  /** A failed card action being fixed by its Session, or handed back to you (server recovery.ts). Absent otherwise. */
  recovery?: AttentionRecovery | null;
  /**
   * The Workspace whose Session this card's work came from, when it isn't `workspaceId`: a PR card is listed in the open
   * Workspace that owns the PR's repo, the only one that may merge it. `orchestratorId` is then a tab of this Workspace.
   */
  originWorkspaceId?: string | null;
}

/** What the user does on a Needs-you card, for the widget's one-word label (`GET /api/attention/summary`). */
export type AttentionVerb = 'answer' | 'review' | 'merge' | 'read';

/** One waiting card, cut down to what a widget shows: no summary, media, secret or prompt text. */
export interface AttentionSummaryItem {
  id: string;
  workspaceId: string;
  workspaceName: string;
  kind: AttentionItem['kind'];
  verb: AttentionVerb;
  /** Redacted, one line, at most 80 characters. */
  title: string;
  at: number;
  /** Set when one tap can settle it without opening the app (an answer card's "Got it"). */
  quick?: { decision: 'acknowledge' };
}

/**
 * Everything waiting on the user across Workspaces, in one answer (`GET /api/attention/summary`, server
 * workspace-agent/summary.ts): every Workspace's Needs-you list plus the idea and Supervisor cards, so `total` is the
 * app's badge. `items` is newest first, at most 12; `workspaces` has one row per scope with
 * something waiting, newest first, and its counts add up to `total`.
 */
export interface AttentionSummary {
  /** Epoch ms the answer was built. Not part of the ETag. */
  generatedAt: number;
  total: number;
  workspaces: { id: string; name: string; count: number; newestAt: number }[];
  items: AttentionSummaryItem[];
}

/** Why a card's action failed (server merge-gate.ts `mergeFailureCode`, plus `foreign-repo`). */
export type AttentionFailureCode =
  | 'foreign-repo' | 'conflicts' | 'checks-failing' | 'behind' | 'draft' | 'branch-rules' | 'refused'
  | 'checks-pending' | 'review' | 'auth' | 'changes-requested';

/**
 * A card's recovery (server recovery.ts): a failed action goes to the Session it came from, once, before it goes to you.
 * - `fixing`: its Session was asked and is on it. `waiting`: nothing to fix, checks are still running. Both are in
 *   `recovering`, not in `items`.
 * - `needs-you`: the one attempt failed, timed out, could not be sent, or only you can unblock it (an approval, a
 *   sign-in, a decision). The card is in `items` with `reason`, `tried` and the exact `userAction`.
 * - `fixed`: the Session's fix passed the same check that had failed; the card is yours again (Merge is never pressed for you).
 */
export interface AttentionRecovery {
  id: string;
  status: 'fixing' | 'waiting' | 'needs-you' | 'fixed';
  code: AttentionFailureCode;
  /** One short plain line: "Needs-you cards is resolving the conflicts". */
  headline: string;
  /** `needs-you`: why it came back to you, what the Session said it tried, and what to do. */
  reason: string | null;
  tried: string | null;
  userAction: string | null;
  orchestratorId: string | null;
  sessionName: string | null;
  requestId: string | null;
  /** `owner/repo` of the PR. */
  repo: string | null;
  /** How many times a Session was asked about this failure (0: never, 2 or more only when you pressed Fix again). */
  attempts: number;
  startedAt: number;
  updatedAt: number;
  /** When it comes back to you if nothing changes. Null once it has. */
  deadline: number | null;
}

/**
 * A notification for one new Needs-you card (`notify` event, and the APNs push to paired phones). Sent once per card id:
 * never for a re-render, a card that was already there when the server started, or one that comes back soon after it
 * went away. A grouped answer card notifies once per answer in it (`cardId` is the answer's own `outcome:<requestId>`).
 */
/**
 * A problem a Session, Project or Worker reported through `submit_feedback` (server/src/workspace-agent/feedback.ts):
 * stuck in a loop, repeated failures, or something weird that does not work as expected. The Workspace agent triages it
 * (`triage_feedback`): `valid` reports get a fix Session (or more context sent to the Session that owns the problem),
 * `invalid` and `duplicate` ones are closed with the reason in `triageNote`.
 */
export type FeedbackCategory = 'stuck' | 'failing' | 'weird' | 'other';
export type FeedbackVerdict = 'valid' | 'invalid' | 'duplicate';

export interface FeedbackReport {
  id: string;
  workspaceId: string;
  /** The reporting Session/Project tab (null when it could not be told apart) and the exact pane that called. */
  orchestratorId: string | null;
  paneId: string;
  /** The reporting agent's display name, captured at submit time so the card survives the tab closing. */
  reporter: string;
  category: FeedbackCategory;
  title: string;
  details: string;
  /** `new` until the Workspace agent triages it, then `triaged-<verdict>`. */
  status: 'new' | 'triaged-valid' | 'triaged-invalid' | 'triaged-duplicate';
  triageNote: string | null;
  triagedAt: number | null;
  /** The fix Session the Workspace agent started or pointed at it, when the verdict was valid. */
  sessionId: string | null;
  at: number;
}

export interface AttentionNotification {
  /** The card's id (`AttentionItem.id`, or a group entry's id): the deep link target. */
  cardId: string;
  workspaceId: string;
  kind: AttentionItem['kind'];
  /** The card kind and a short subject: "Decision · Pick a database". */
  title: string;
  /** One line. */
  body: string;
  orchestratorId: string | null;
  at: number;
}

/** One answer folded into a grouped answer card (`AttentionItem.group`). */
export interface AttentionGroupEntry {
  /** The answer's own card id (`outcome:<requestId>`). */
  id: string;
  requestId: string;
  title: string;
  summary: string;
  at: number;
  chat: ChatCard;
}

// ---- Routines: yes/no checks re-run until true ------------------------------------------

/**
 * A check an orchestrator registers while it waits on something; Shephrd re-runs it every `everyMs` and pings the
 * Workspace agent once it is true (server/src/workspace-agent/routines.ts).
 */
export interface Routine {
  id: string;
  workspaceId: string;
  /** The Project it watches; null for a Workspace-wide question. */
  orchestratorId: string | null;
  title: string;
  /** `pr-merged` needs no model; `question` is one cheap model call that must answer true or false. */
  check: { kind: 'pr-merged'; prUrl: string } | { kind: 'question'; question: string };
  everyMs: number;
  expiresAt: number;
  status: 'active' | 'fired' | 'expired' | 'cancelled';
  nextAt: number;
  createdAt: number;
  /** `workspace agent`, or the pane id of the Project agent that added it. */
  createdBy: string;
  checks: number;
  last: { at: number; answer: boolean; why: string; fingerprint: string | null } | null;
  /** The newest entry of its run log (`GET /workspaces/:id/scheduler/routine/:id/runs`); only on `scheduled`, null before its first run. */
  lastRun?: SchedulerRun | null;
}

// ---- Reminders: time-triggered check-ins (the Routine's time-based sibling) ----------------

/** When a reminder fires. `once` at an instant; `every` a fixed interval; `cron` five fields in the reminder's timezone. */
export type ReminderSchedule =
  | { kind: 'once'; at: number }
  | { kind: 'every'; everyMs: number }
  | { kind: 'cron'; expr: string };

/**
 * A time-triggered check-in. When due, the Workspace agent gets `[reminder] <title>: <task>` through the same path as
 * `[report]`. `builtin: 'health'` is the Session health check, `'pr-ready'` the PR-ready check (server pr-sweep.ts), one
 * each per Workspace.
 */
export interface Reminder {
  /** "rm-xxxxxxxx" */
  id: string;
  workspaceId: string;
  /** The Session/Project it is about; null for the Workspace. Delivery always goes to the Workspace agent. */
  orchestratorId: string | null;
  title: string;
  /** What the Workspace agent should do when it fires. */
  task: string;
  /** The schedule as written: "3d", "tomorrow 9am", "every weekday at 10am", "0 10 * * 1-5". */
  when: string;
  schedule: ReminderSchedule;
  /** IANA timezone the schedule is read in. */
  timezone: string;
  /** `health`: the built-in Session health check (one per Workspace). null for agent/user reminders. */
  builtin: 'health' | 'pr-ready' | null;
  /** false = paused (only the built-in can be paused; cancelling it pauses it). */
  enabled: boolean;
  status: 'active' | 'done' | 'cancelled';
  /** Next fire time; null when done, cancelled or paused. */
  nextAt: number | null;
  lastAt: number | null;
  runs: number;
  /** One line about the last run ("3 moving · 1 stuck · 1 waiting on you"), or null. */
  lastResult: string | null;
  createdAt: number;
  /** `workspace agent`, `user` (the app), `shephrd` (built-in), or a pane id. */
  createdBy: string;
  /** The newest entry of its run log (`GET /workspaces/:id/scheduler/reminder/:id/runs`); only on `scheduled`, null before its first run. */
  lastRun?: SchedulerRun | null;
}

// ---- Scheduler run log: one row per time a reminder or routine fired ------------------------

export type SchedulerKind = 'reminder' | 'routine';

/**
 * `fired`: started, not finished (or delivered and awaiting nothing more); `ok`: finished; `failed`: threw, `text` is the
 * error; `cancelled`: its item was cancelled mid-run; `skipped`: it came due and did nothing (a routine with nothing new
 * to check, an expired routine, a built-in with no handler).
 */
export type SchedulerRunStatus = 'fired' | 'ok' | 'failed' | 'cancelled' | 'skipped';
export type SchedulerTrigger = 'schedule' | 'manual';

/** One run of a reminder or routine (server/src/workspace-agent/scheduler-runs.ts). Kept: the newest 50 per item. */
export interface SchedulerRun {
  id: number;
  kind: SchedulerKind;
  itemId: string;
  workspaceId: string;
  startedAt: number;
  /** null while `fired` (still running). */
  finishedAt: number | null;
  status: SchedulerRunStatus;
  trigger: SchedulerTrigger;
  /** `finishedAt - startedAt`; null while running. */
  durationMs: number | null;
  /** The result, or the error when `failed`; at most 4096 characters (`truncated` says it was cut). */
  text: string | null;
  truncated: boolean;
}

/** `GET /workspaces/:id/scheduler/:kind/:itemId/runs?limit=&before=`: newest first. Pass `nextBefore` as `before` for the next page. */
export interface SchedulerRunPage {
  runs: SchedulerRun[];
  nextBefore: number | null;
}

/** `GET /workspaces/:id/scheduled`: what the app's "Automations" section shows. */
export interface ScheduledItems {
  /** Active reminders (the paused built-in included), soonest first; paused/null nextAt last. */
  reminders: Reminder[];
  /** Active routines, soonest first. */
  routines: Routine[];
  /** One-off reminders that have fired (`status: 'done'`), newest first, at most 10: kept so their run log stays reachable. */
  finishedReminders: Reminder[];
  /** Routines that settled or expired (`fired` / `expired`), newest first, at most 10. */
  finishedRoutines: Routine[];
}

// ---- Standups: one short update per project (Workspace folder), the Overview page ------------------

/**
 * One project's standup for the Overview page (`GET /api/standups`): one per Workspace (folder) that has live agents
 * or delivered work in the last 24 h, written about the project as a whole, not per Session. Built from the facts of
 * every agent in the Workspace (the Workspace agent and each live Session: plan todos and their `completedAt`,
 * reports, PRs, Needs you, activity, the last reply) plus the ledger's requests, and summarised by one cheap model
 * call per Workspace; cached by a fingerprint of those facts (regenerated when they change, at most every ~2 min, and
 * every ~30 min). `source: 'facts'` when the model call failed or hasn't finished: the lists are then built from the
 * facts alone.
 */
export interface Standup {
  /** The Workspace id (one standup per Workspace). */
  id: string;
  workspaceId: string;
  /** Something in this project is waiting on the user right now. */
  needsYou: boolean;
  /** Live agents it was built from (the Workspace agent and each live Session). */
  agents: number;
  /** Done since the last standup (the last 24 h): merged PRs and delivered work, short lines, newest first. */
  done: string[];
  /** Doing now: what the project is in the middle of, short lines. May be empty. */
  doing: string[];
  /** Needs you / blocked: short lines. Empty when nothing is in the way. */
  blocked: string[];
  /** Next: what comes after, short lines. May be empty. */
  next: string[];
  /** Its agents' PRs in this Workspace's repo (never another repo's). */
  prs: StandupPr[];
  /** Latest activity of any of its agents (ms epoch). */
  lastActiveAt: number;
  /** When these words were written (ms epoch). */
  generatedAt: number;
  /** `model`: summarised by the cheap model. `facts`: built from the facts only (model failed, or still running). */
  source: 'model' | 'facts';
}

export interface StandupPr {
  url: string;
  number: number | null;
  state: AttentionPr['state'];
  checks: AttentionPr['checks'];
}

// ---- Screen prompts: an agent stuck on an interactive terminal prompt, read off its screen -------------------------

/**
 * A prompt an agent pane is stuck on, read off its visible screen (server/src/prompts/screen.ts) while herdr reports the
 * agent `blocked`: a TUI menu (a `❯` cursor over options, "Enter to confirm · Esc to cancel"; Claude Code's folder-trust
 * and permission menus, Codex's trust and hook review), a `(y/n)` question, or, when the screen matches none of those,
 * `unknown` (the screen's last lines and a reply box). Answered with `POST /api/screen-prompts/:id/answer`: the server
 * re-reads the screen, refuses if the prompt changed, sends the keys (arrows then Enter, `y`/`n` then Enter, or the text
 * then Enter), and re-reads it again to say whether the agent moved on. One per stuck prompt: `id` changes when the
 * prompt on screen does (moving its cursor doesn't), and the card goes when the screen no longer shows it.
 */
export interface ScreenPrompt {
  /** `sp_<12 hex>`: the pane and what the prompt asks (question, options), not where the cursor is. */
  id: string;
  paneId: string;
  kind: 'menu' | 'yesno' | 'unknown';
  /** What is being asked, in plain words ("Trust this folder so Claude Code can work in it?"); null for `unknown`. */
  question: string | null;
  /** The exact thing at stake under the question: a command, a folder, a package. Null when there is none. */
  detail: string | null;
  /** In screen order. `key`: the option's own key as shown ("1", "y"), else its 1-based position. */
  options: { key: string; label: string; description: string | null }[];
  /** Takes typed text plus Enter (an `unknown` screen); menus and y/n questions take one of their options. */
  freeText: boolean;
  /**
   * Looks destructive or sensitive (deleting, force, `rm`, overwriting, credentials, permission to run commands or to
   * trust a folder): the apps show `reason`, give no option a default look, and only an explicit tap answers it.
   * Shephrd never answers one on its own.
   */
  destructive: boolean;
  /** Why it is `destructive` ("Deletes files", "Force-pushes"), else null. */
  reason: string | null;
  /** The screen's last non-blank lines (at most 20), as the agent shows them: the card's Details, and all of `unknown`. */
  screen: string;
  /** Which agent is asking, as the card names it ("claude-7 · adhd cooking assist"). */
  agent: string | null;
  /** When it was first seen, ms. */
  at: number;
}

/** `POST /api/screen-prompts/:id/answer`: one of `option` (0-based index into `options`) or `text`. */
export interface ScreenPromptAnswer {
  option?: number;
  text?: string;
}

/**
 * The answer was typed. `movedOn`: the screen no longer shows that prompt a moment later (re-read up to a few seconds);
 * false means the keys went in but the prompt is still there, and `prompt` is what is on screen now (null: nothing).
 */
export interface ScreenPromptAnswerResult {
  ok: true;
  keys: string[];
  movedOn: boolean;
  prompt: ScreenPrompt | null;
}

// ---- Pending prompts: Claude Code's AskUserQuestion and permission requests, answered from the app ----------------

/**
 * One choice on a pending prompt. `n` is its 1-based number (what the terminal menu shows). On a permission prompt
 * `effect` says what it does: `allow` once, `allow-always` (adds the rules Claude Code suggested, `PendingPrompt.alwaysRule`;
 * the apps draw it apart), or `deny`.
 */
export interface PendingPromptOption {
  n: number;
  label: string;
  description: string | null;
  effect?: 'allow' | 'allow-always' | 'deny';
}

/** One question of an AskUserQuestion call (it asks 1–4 at once). */
export interface PendingPromptQuestion {
  /** The short chip label Claude gave it, e.g. "Framework". */
  header: string | null;
  question: string;
  options: PendingPromptOption[];
  multiSelect: boolean;
  /**
   * How the app lays the options out, decided once on the server (`promptLayout` in server/src/prompts/pending.ts):
   * `buttons` = compact buttons that wrap onto the next line (single-select, short labels, no descriptions);
   * `boxes` = one full-width tappable box per option with its label and description (checkboxes when `multiSelect`).
   */
  layout: PendingPromptLayout;
}

export type PendingPromptLayout = 'buttons' | 'boxes';

/**
 * A prompt a Claude Code Session is waiting on, captured by the shephrd plugin's hooks as structured data (never read
 * off the screen): `question` = an AskUserQuestion call (PreToolUse), `permission` = a tool permission request
 * (PermissionRequest). The hook holds the prompt open while the app answers (`POST /api/prompts/:id/answer`); when no
 * answer comes before `expiresAt` it lets the normal terminal prompt show instead. `title`, `body`, `options` and
 * `multiSelect` are the first question's (or the permission's); `questions` has every question.
 */
export interface PendingPrompt {
  id: string;
  paneId: string;
  kind: 'question' | 'permission';
  title: string;
  body: string;
  options: PendingPromptOption[];
  multiSelect: boolean;
  questions: PendingPromptQuestion[];
  /** Permission: the tool asking (`Bash`, `Edit`, `mcp__x__y`); null for a question. */
  tool: string | null;
  /** Permission: exactly what it wants to run or touch (the command, the file path, the URL), or the input as JSON. */
  command: string | null;
  /** Permission: what "Yes, and don't ask again" adds, e.g. `Bash(npm run lint:*)`; null when Claude Code suggested nothing. */
  alwaysRule: string | null;
  /** Every prompt takes typed text: a question's own answer ("Type something"), or a permission's "No, and tell Claude…". */
  freeText: boolean;
  createdAt: number;
  expiresAt: number;
}

/**
 * `POST /api/prompts/:id/answer`. Either `cancel` (Esc: a question is dismissed, a permission denied and the turn
 * stopped), or one answer per question in order: `choices` (option numbers; one unless `multiSelect`) or `text`.
 * A permission takes one answer.
 */
/**
 * An agent asked for an API key or other secret (`request_secret`, server/src/secrets/): the user pastes it on the card
 * and the server writes `name=value` into `target`. The value never reaches the agent, a transcript, an event, a log
 * or a push; the agent only hears `{saved: true, name, path}` or `{cancelled: true}`.
 */
export interface SecretRequest {
  id: string;
  /** The env var name, `^[A-Z][A-Z0-9_]*$`. */
  name: string;
  /** Why the agent needs it, in its words. */
  why: string;
  /** Short markdown: numbered steps to create or find the secret, with links (required; the card renders it, links clickable). */
  howTo: string;
  /** The env file it goes into: absolute, resolved (no symlinks), gitignored when inside a git repo. */
  target: string;
  /** Whether `target` already sets `name` (Save replaces that line). */
  replaces: boolean;
  /** Who is asking: "Workspace agent", or the Session / Project name. */
  who: string;
  /** The asking agent's pane; null for the headless Workspace agent. */
  paneId: string | null;
  orchestratorId: string | null;
  workspaceId: string;
  /** A request has no deadline: its card stays until the user saves or cancels it. */
  createdAt: number;
  /** `text`: a pasted value into an env file. `file`: an uploaded file, stored 0600 at `target` (+ the file's extension). */
  kind: SecretKind;
  /** `file` only: the extensions it takes (`['.p8']`, lower case); empty = any. The card shows them and rejects others. */
  accept: string[];
  /** `file` only: the largest upload in bytes (1 MB). */
  maxBytes: number;
  /** `file` only: an env file that also gets the file's text under `name` (a `.p8`, `.pem` or `.json`), or null. */
  envTarget: string | null;
}

export type SecretKind = 'text' | 'file';

/** `POST /api/secrets/:id/answer`: the pasted value, or `cancel`. */
export interface SecretAnswer {
  value?: string;
  cancel?: boolean;
}

/** The answer route's reply (also what the agent's tool returns, minus `ok`). Never carries the value. */
/**
 * `POST /api/secrets/:id/file?filename=<name>`: the file's raw bytes as the body (`application/octet-stream`, at most
 * `SecretRequest.maxBytes`); answers `SecretAnswerResult`. 400 a wrong type or empty file, 413 too big, 409 not open.
 */
export interface SecretAnswerResult {
  ok: true;
  saved?: true;
  cancelled?: true;
  name: string;
  /** The file it was saved to; absent when cancelled. */
  path?: string;
}

export interface PendingPromptAnswer {
  cancel?: boolean;
  answers?: { choices?: number[]; text?: string }[];
}

// ---- Calls: a live voice call with a Workspace's agent (OpenAI Realtime), started from its standup card ------------

/** `POST /api/calls`: start a call with this Workspace's agent context. */
export interface CallStartRequest {
  workspaceId: string;
  /** What the user is calling about (a Needs-you card's title, from the notification action): the call opens there. */
  topic?: string;
}

/**
 * One call (`POST /api/calls` → 201, `GET /api/calls/:id`). The device opens `url` with `Authorization: Bearer
 * <clientSecret>` and streams PCM16 24 kHz audio both ways; tools run on the server (`POST /api/calls/:id/tool`).
 */
export interface CallSession {
  /** `call_xxxxxxxx`. */
  id: string;
  workspaceId: string;
  workspaceName: string;
  provider: 'openai';
  /** `gpt-realtime-2.1`. */
  model: string;
  /** `marin`. */
  voice: string;
  /** Short-lived OpenAI client secret (ek_…) for this call only. Never the API key. Omitted from GET /calls/:id. */
  clientSecret?: string;
  /** When the client secret stops working (ms epoch). */
  expiresAt: number;
  /**
   * The realtime WebSocket the device opens with `Authorization: Bearer <clientSecret>`,
   * e.g. wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1
   */
  url: string;
  /** ms epoch. */
  startedAt: number;
  /** Hard cap; the device ends the call at this length. 1800. */
  maxDurationSec: number;
  /** The call screen's right rail ("On this call"). */
  rail: CallRail;
}

/** The call screen's right rail: what the call is about. */
export interface CallRail {
  /** This Workspace's open Needs-you cards. */
  needsYou: CallRailItem[];
  /** The Workspace's open PRs (same shape as the standup card's). */
  prs: StandupPr[];
}

export interface CallRailItem {
  /** The Needs-you card id (`answer_card` takes it). */
  id: string;
  title: string;
  detail?: string;
}

/** `POST /api/calls/:id/tool`: a realtime function call the device received, run on the server. */
export interface CallToolRequest {
  /** The realtime function call's call_id. */
  callId: string;
  name: string;
  /** The arguments JSON text exactly as the model sent it. */
  arguments: string;
}

/** Always 200: `output` is what the model reads, even when the tool failed or refused. */
export interface CallToolResult {
  /** Text handed back to the model as function_call_output. */
  output: string;
  /** Set when the tool did something the user should see on the rail ("Sent to Share links: rebase on main"). */
  action?: CallAction;
}

/** Something a call's tool did (a message sent, a card answered), shown on the rail with ✓ or ✗. */
export interface CallAction {
  id: string;
  label: string;
  status: 'done' | 'failed';
  /** ms epoch. */
  at: number;
}

export interface CallTranscriptLine {
  who: 'user' | 'agent';
  text: string;
  /** ms epoch. */
  at: number;
}

/** `POST /api/calls/:id/end`: the call's transcript, for the summary posted into the Workspace agent chat. */
export interface CallEndRequest {
  transcript: CallTranscriptLine[];
  reason?: 'user' | 'timeout' | 'error';
}

/**
 * `POST /api/calls/:id/resume`: the device's socket dropped (a network change) and it wants the same call back. The
 * server mints a fresh client secret for a new realtime session whose instructions carry this transcript, so the model
 * carries on where it left off. Answers the `CallSession` again (same id, `startedAt` and cap; a new `clientSecret`,
 * `expiresAt` and rail), or `CallError` 404 `not-found`, 410 `expired` (ended or past its cap), 503 `no-key`, 502
 * `provider-error`.
 */
export interface CallResumeRequest {
  transcript: CallTranscriptLine[];
}

export interface CallEndResult {
  ended: true;
  /** A summary went into the Workspace agent chat (false when the call was already ended, or the post failed). */
  summaryPosted: boolean;
}

export type CallErrorCode = 'no-key' | 'provider-error' | 'not-found' | 'expired' | 'budget';

/**
 * A calls route's error body: 503 `no-key`, 502 `provider-error`, 404 `not-found`, 410 `expired`, 429 `budget`
 * (today's estimated call spend reached `SHEPHRD_CALL_DAILY_CAP_USD`; `message` says so plainly). Never carries a key.
 */
export interface CallError {
  error: CallErrorCode;
  message: string;
}
