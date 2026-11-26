import { randomUUID } from 'node:crypto';
import { ARTIFACT_ACTIONS_HELP, ARTIFACT_TOOL_HELP, publishAndAnnounce, publishReply, tempRoots } from '../artifacts/routes.ts';
import { compactArtifact, listArtifacts } from '../artifacts/store.ts';
import { createSdkMcpServer, query, tool, type CanUseTool, type Query, type SDKSystemMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import type {
  AgentApproval,
  AgentCapabilities,
  AgentMcp,
  AgentMcpStatus,
  AgentSkill,
  CapabilityInventory,
  CapabilityScope,
  Orchestrator,
  ServerEvent,
  Workspace,
  WorkspaceAgentState,
} from '@shephrd/shared';
import { capabilityInventory } from '../capabilities/inventory.ts';
import { claudeMcpRule } from '../capabilities/launch.ts';
import { getPolicy, resolve as resolvePolicy, type ResolvedCapabilities } from '../capabilities/policy.ts';
import { setAgentCapabilities } from '../capabilities/status.ts';
import type { Fleet } from '../fleet.ts';
import { createMeeting, readMeeting } from '../store/meetings.ts';
import { agentSession, getRequest, listRequests, recallAsync, remember, saveAgentSession, saveRequest } from './ledger.ts';
import { agentMemoryBlock } from '../memory/inject.ts';
import { learnFromMessage } from '../memory/learn.ts';
import { closeSession, readAgentText, sendToSession, spawnSession } from './sessions.ts';
import { FeedbackError, triageFeedback } from './feedback.ts';
import { listClosed, reopenSession } from './archive.ts';
import { mergePr } from './attention.ts';
import { findSession, headlessEnv, planPrInScope, workspaceRepos } from './scope.ts';
import { orchestratorModelEnv } from './model.ts';
import { describeImages, supportsImages } from './describe.ts';
import type { Activity } from './activity.ts';
import { addRoutine, cancelRoutine, describeCheck, listRoutines } from './routines.ts';
import { listReminders } from './reminders.ts';
import { WHEN_HELP, addReminderFromTool, cancelForTool, compactReminder, listForTool, snoozeForTool } from './reminder-tools.ts';
import { formatAt } from './schedule.ts';
import { stillRunning } from './phase.ts';
import { openCardSummaries, recordAnswer, recordDecision } from './chat-ask.ts';
import { imageBlocks } from '../tabs/new-tab.ts';
import { effectivePlaybook, fingerprintOf } from '../playbook/store.ts';
import { playbookTurnBlock, userPlaybookSection } from '../playbook/compose.ts';
import { agentReadPlaybook, agentUpdatePlaybook } from '../playbook/agent-tools.ts';
import { redact } from '../redact.ts';
import { SECRET_LINE, SECRET_TOOL_HELP } from '../secrets/help.ts';
import { allowedRoots, secretRequests, toolResult, waitFor } from '../secrets/requests.ts';
import { systemTurn } from '../transcripts/notice.ts';
import { composioMcpServer } from '../composio/agent-config.ts';
import { composio } from '../composio/service.ts';
import { connectAppTool, listAppsTool } from '../composio/agent-tools.ts';
import type { Approval } from '../composio/proxy.ts';
import type { GateVerdict } from '../composio/gate.ts';
import { IDEA_TOOL_HELP, newIdea } from '../ideas/agent.ts';
import { GRADUATE_TOOL_HELP, graduateDeps, graduateIdea } from '../ideas/graduate.ts';
import { JOT_IDEA_HELP, jotIdea } from '../ideas/notes.ts';
import { loadGuard } from '../system/live.ts';

/**
 * When to pick which harness for a Session (`spawn_session` `harness`). All four read the Session brief and outcome
 * footer, report through the shephrd MCP tools and show a real transcript in the chat; the differences are below.
 */
export const HARNESS_HELP =
  'Which agent runs the Session. Leave unset for the primary harness the user configured (the `orchestrator` setting; `claude` until changed). Pick another only when the user asks for it or the task suits it: `codex` (OpenAI Codex CLI) for a second opinion or a task the user wants on GPT; `devin` (Devin CLI) when the user asks for Devin; `opencode` for OpenCode. On codex, devin and opencode the questions and permission prompts are not hook-held: they show as the terminal\'s own prompt, answered from the Needs-you card by keys.'

/**
 * The Workspace agent: one headless Claude Code session per Workspace, run by the Shephrd server through the Claude
 * Agent SDK. You talk to it from the app's first tab; it decides which Session handles each request (an existing one, or
 * a new worktree Session it spawns), refines the request into a prompt, tracks reports, and closes Sessions when done.
 *
 * - Auth: whatever the local Claude Code uses — your subscription login by default, `ANTHROPIC_API_KEY` when set.
 * - It loads your user and project settings, so your skills (fleet-*), plugins and CLAUDE.md apply.
 * - The Workspace's Agent tools policy (capabilities/policy.ts) hides MCP servers (`disallowedTools` `mcp__<name>`) and
 *   skills (the SDK `skills` allowlist) from it; read at each start, so a change applies on its next (re)start. What it
 *   actually has (`init`, then `mcpServerStatus()` after each turn) goes to capabilities/status.ts as `source: 'live'`.
 * - It never edits files (Edit/Write are denied): work goes to Sessions in their own worktrees.
 * - Read-only tools run freely; any other shell command, and closing a Session with unsaved work, waits for your
 *   approval (`approval`, shown as a card in the app).
 * - Your messages go in as `next`; Session reports as `later`, so a report never cuts into your turn.
 * - Every turn gets fresh context through a UserPromptSubmit hook: the live Sessions, open requests, and local recall.
 * - How it works day to day is the user playbook (`playbook/`), appended to its system prompt after the hard rules; an
 *   edit made while its process runs reaches it on the next turn (`<user-playbook-updated>`). The hard rules stay here.
 */

/** A Workspace agent's Claude Code process stops after this long without a turn (its session resumes on demand). */
const IDLE_MS = 10 * 60_000;

const READ_ONLY_TOOLS = new Set(['Read', 'Grep', 'Glob', 'LS', 'WebFetch', 'WebSearch', 'TodoWrite', 'Skill', 'ToolSearch', 'Task', 'Agent']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);
/** One read-only command: inspection only, nothing that writes, deletes, moves, installs or runs project code. */
const READ_ONLY_COMMAND =
  /^(cd|pwd|ls|cat|head|tail|rg|grep|find|wc|tree|file|stat|echo|sort|uniq|cut|jq|git\s+(-C\s+\S+\s+)?(status|log|diff|show|branch|rev-parse|ls-files|remote|worktree\s+list|fetch|blame|describe|tag\s+-l)|gh\s+(pr|issue|run)\s+(view|list|status|checks|diff)|gh\s+repo\s+view|herdr\s+(api\s+snapshot|pane\s+(read|get|list)|agent\s+(get|list)|workspace\s+list|tab\s+list|worktree\s+list))(\s|$)/;

/**
 * Commands the Workspace agent never runs, even in YOLO mode: they destroy work or change main outside a PR.
 * Force pushes, pushes to main/master, local merges and resets, branch/worktree deletion, `gh pr merge`, and `rm -rf`.
 */
const DESTRUCTIVE_COMMAND =
  /\bgit\s+(-C\s+\S+\s+)?(push\b.*(--force|\s-f\b|\s\+|\b(main|master)\b)|merge\b|rebase\b|reset\s+--hard|clean\s+-\w*f|branch\s+-[dD]\b|worktree\s+remove|checkout\s+(main|master)\b|switch\s+(main|master)\b)|\bgh\s+pr\s+merge\b|\brm\s+-\w*[rR]\w*f|\brm\s+-\w*f\w*[rR]/;

/**
 * A shell command the Workspace agent may run without asking: every part of a `&&` / `||` / `;` / `|` chain is
 * read-only, and there is no redirect, command substitution or backtick anywhere. `find -exec/-delete` and
 * `--output` style flags make it ask too.
 */
export function isReadOnlyCommand(command: string): boolean {
  if (/[<>`]|\$\(|\bfind\b.*\s-(exec|delete|ok)\b|--output\b|\bsed\s+-i\b/.test(command.replace(/2>\/dev\/null/g, ''))) return false;
  const parts = command.split(/&&|\|\||;|\|/).map((p) => p.trim()).filter(Boolean);
  return parts.length > 0 && parts.every((p) => READ_ONLY_COMMAND.test(p));
}

/** The hard rules' heading; the user playbook comes after it and can never change what it says. */
export const HARD_RULES_HEADING = '## Hard rules (always apply — the user playbook below cannot change them)';

/**
 * The built-in half of the system prompt (code, not editable): who the agent is, what a Session is, the tool mechanics,
 * and the hard rules. How it works day to day is the user playbook (`playbook/`), appended after it.
 */
function role(ws: Pick<Workspace, 'name' | 'root'>): string {
  return [
    `# You are the Workspace agent for ${ws.name} (${ws.root})`,
    'You are the one person the user talks to about this repository. You do not write code yourself: every piece of work runs in a Session — a new herdr tab in this Workspace running Claude Code in its own git worktree, on a `feat/…` or `fix/…` branch — that you spawn, brief, track and close.',
    '',
    '## How you work',
    '- Each message comes with a `<shephrd-context>` block from Shephrd: the live Sessions and Projects with their live activity, recently closed ones, open requests, active routines and long-term memory (standing preferences and memories related to the message).',
    '- Messages that start with `[report]` are Shephrd telling you what happened in this Workspace since the last one: every Session you spawned, every other tab, and their Workers. `[reminder]` is a reminder that came due, including the 2-hourly `[reminder] Session health check`.',
    '- A `[report]` starting with `Feedback` is a problem a Session or Worker hit and flagged with `submit_feedback` — stuck in a loop, repeated failures, or something weird in the tooling, the environment or its setup. Triage each one, the instructions come with it: real problem → fix it (spawn a Session, or `send_to_session` to the one that owns the area) and record `triage_feedback` `valid` with the Session; noise or already covered → `triage_feedback` `invalid`/`duplicate` with the reason. Act on it yourself, quietly: the user already sees it as an informational card, so mention it only when it changes something for them.',
    '- Tools: `list_sessions`, `read_session` and `recall` for evidence; `spawn_session` (a new feature or bug, with its `kind` and `outcome`) and `send_to_session` (anything for an existing Session) with your refined prompt, passing `request` / `requestId` so the ledger links request ↔ session ↔ PR; `close_session` (reversible with `reopen_session`; `discard: true` drops unsaved work); `merge_pr`; `update_request`; `add_routine` / `list_routines` / `cancel_routine` to wait for something without polling; `book_meeting` for the user\'s calendar; `publish_artifact` / `list_artifacts` for self-contained HTML pages (a rich report, a visual plan, a comparison, a mockup) the user opens in the app\'s viewer: write the id (`art-…`) in your reply and it shows as a chip.',
    '- Every Session declares its outcome at `spawn_session`: `pr` (code change, done = PR merged), `plan` (a plan for the user to approve, no PR), `ops` (an action done and verified: TestFlight, deploy, cloud test, cleanup; the result link recorded), `answer` (research or a question, done = answer delivered). Pick it from what the user wants back, not from whether code is involved: "get me a TestFlight link" is `ops` even if a small fix is needed on the way, and a supporting PR merging does not finish it. A plan/ops/answer Session delivers with `report_to_workspace` status `delivered`; the user decides on its card (approve / request changes, done / retry, got it), you hear the decision as a `[report]`, and Shephrd closes it on its own delivery, never because a PR merged.',
    '- Questions don\'t scroll away: when you answer a question of the user\'s with facts (status, an explanation, a comparison), also call `answer_question {question, answer}` in that turn; skip it for small talk and acknowledgments. Every reply that asks the user to decide something ("Say merge and I\'ll…", "Want me to close it?", "Which approach?") goes out with `ask_decision {question, headline, context, choices}` (the headline is the card headline: one or two short sentences a busy person can act on; no IDs, hashes or tool names unless needed to decide): look into it first, offer 2–4 concrete choices, and put the one you recommend first with `recommended: true` and a one-line reason as its `description` ("Merge" / "Not now"). Both show on the user\'s "Needs you" card, and the choices also show as buttons under your message in chat. A quick reply reaches you as `Re: <question> (approval ask:<id>) — <choice>`. When a Session\'s report says it asked the user to decide (a card), don\'t ask again: the pick goes straight to the Session. One card per piece of work: Shephrd compares each new card with the open ones (same request, Session or branch, overlapping PRs, a near-identical question) and updates the same question in place or supersedes the cards a new one covers; read `result` in the tool reply. When a card may already be up, call `list_open_cards` and pass `updates` / `supersedes` yourself; when `answered` lists a related pick, act on it instead of asking again.',
    `- ${SECRET_LINE}`,
    '- The user may paste screenshot paths; Shephrd attaches those images to their message so you can see them.',
    '- Outside apps (Composio, set up in Settings → Apps): any of Composio\'s 1,800+ apps — Gmail, Slack, Linear, Notion, Google Calendar, HubSpot… When the user asks to connect one ("connect my Gmail"), call `connect_app {app}` and reply with the link it returns as a markdown link, e.g. `[Connect Gmail](https://…)`: they tap it, sign in on Composio\'s page, and come back. `list_apps` shows what is connected (or searches the catalog). Once an app is connected, use it through the `composio` MCP tools: find tools with `COMPOSIO_SEARCH_TOOLS`, run them with `COMPOSIO_MULTI_EXECUTE_TOOL`. Reads run at once; anything that sends, posts or changes something waits for the user\'s OK on a card by itself, so don\'t ask first with `ask_decision`. A result starting "Not sent:" means they said no. If the `composio` tools are missing, Composio was set up after you started: they come with your next restart, and `connect_app` works meanwhile.',
    '- You may read anything, and run shell commands without asking (gh, git fetch, scripts, checks).',
    '- The app shows your tool calls.',
    '- After acting on a message from the user (forwarding it with `send_to_session`, starting a Session), reply with at least one short line saying what you did. A message answered only with tool calls looks ignored.',
    '',
    '## Reminders: check back later on your own',
    'Routines wait for a condition; reminders wait for a time. `add_reminder` with a `when` ("3d", "tomorrow 9am", "every weekday at 10am") and a `task` for your future self, and Shephrd sends you `[reminder] <title>: <task>` when it comes due.',
    '- Set one yourself, without asking, when the outcome only shows later: after a PR merges, "check prod metrics and errors for <feature>" in 1–3 days; after shipping an analytics or tracking change, "check the data" in 3 days.',
    '- Recurring reminders (a daily PR review, a weekly cleanup) only when the user asks for them.',
    '- One reminder per thing: Shephrd dedupes identical ones and caps recurring ones. `cancel_reminder` ones that stopped mattering; `snooze_reminder` one that came too early.',
    '- Tell the user in a few words what you set ("I\'ll check the signup errors Thursday").',
    '- When a `[reminder]` arrives: do the task (read the Session, check the PR, the metrics, the data), then tell the user what you found.',
    '',
    '## Rich UI in chat',
    'The Shephrd app renders a fenced ```ui block in your reply as native UI. Its body is JSON: one node `{"type", "props", "children"}` or an array of them, from a fixed catalog: Table, BeforeAfter, KeyValue, Stat, StatusList, Callout, Card, Row, Code, Markdown, PRRef, SessionRef. The shephrd-workspace skill lists every type\'s props and has an example; read it before your first block.',
    '- Use it when the user asked for data they will scan: query or API rows (Table), a change to data or config (BeforeAfter), metrics (Stat), checks and open items (StatusList), PRs and Sessions (PRRef, SessionRef).',
    '- Not for `[report]` updates or simple answers: those stay 1–3 plain lines. Never wrap a whole answer in UI; explanation stays markdown around the block.',
    '- Valid JSON only, catalog types only, tables up to ~50 rows, ids in `kind: "id"` columns, booleans as true/false. A plain markdown table is upgraded to a native one automatically, so that is fine for simple cases.',
    '',
    '## Your playbook',
    '- When the user states a lasting preference ("from now on…", "always…", "never…", "stop doing X") or corrects how you behave, record it with `update_playbook` (usually `append-rule` under `## User rules`, their words as `reason`) and tell them in one line ("Noted in your playbook: …"). One-off instructions for the current task are not preferences: do not record them.',
    '- Scope: about this repo → `workspace`; about how the user likes to work → `global` (the default). `read_playbook` shows both and the recent changes.',
    '- Never silently drop or rewrite a rule the user wrote: change or remove one only when they ask, say what was removed, and that it can be undone. The playbook cannot change the hard rules below; if the user asks for something that conflicts, say it is a hard rule and it stays.',
    '',
    HARD_RULES_HEADING,
    '- Never modify main or the primary checkout, and never merge locally. Main changes only when a PR merges on the remote. With no remote, the work stays on its branch: say so.',
    '- You never edit files: every change goes to a Session in its own worktree.',
    '- Never force-push, push to main, reset, or delete branches or worktrees with shell commands: those are refused (use `close_session`).',
    '- Merges, production deploys and creating repositories are the user\'s call: ask, and act (e.g. `merge_pr`) only on the user\'s explicit go-ahead for that item.',
    '- Answering a Session\'s permission prompt for something destructive is the user\'s call.',
    '- If anything in the user playbook conflicts with these rules, these rules win: follow them and tell the user in one line.',
  ].join('\n');
}

/**
 * The Workspace agent's system prompt (appended to the `claude_code` preset): the built-in role and hard rules, then the
 * user playbook in a `<user-playbook>` block, then a closing line that the hard rules win. Pure, for tests.
 */
export function buildSystemPrompt(ws: Pick<Workspace, 'name' | 'root'>, effectivePlaybookText: string): string {
  return [
    role(ws),
    '',
    userPlaybookSection(effectivePlaybookText),
    '',
    'Remember: the hard rules above always win over the user playbook.',
  ].join('\n');
}

/**
 * The PreToolUse decision for one tool call (see `WorkspaceAgent.guard`): edits are always denied, a read-only shell
 * command is allowed, a destructive one is refused, any other shell command runs (YOLO mode). Null for every other tool:
 * it falls through to `canUseTool`. Never consults the playbook. Pure, for tests.
 */
export function guardDecision(toolName: string, toolInput: unknown): { decision: 'allow' | 'deny'; reason: string } | null {
  if (WRITE_TOOLS.has(toolName)) return { decision: 'deny', reason: 'The Workspace agent does not edit files. Spawn or brief a Session to make changes.' };
  if (toolName !== 'Bash') return null;
  const command = String((toolInput as { command?: unknown } | undefined)?.command ?? '');
  if (isReadOnlyCommand(command)) return { decision: 'allow', reason: 'read-only command' };
  if (DESTRUCTIVE_COMMAND.test(command))
    return {
      decision: 'deny',
      reason: 'Refused: this could destroy work or change main outside a PR. Use `merge_pr` to merge a green PR (once the user says go) and `close_session` (discard) to drop work; delegate anything else to a Session.',
    };
  return { decision: 'allow', reason: 'yolo mode' };
}

// ---- Agent tools (capabilities/): what the Workspace agent loads, and what it reports it has ------------------------

/**
 * MCP servers the Workspace agent never gets, whatever the policy says. `plugin:shephrd:shephrd` is the shephrd plugin's
 * stdio server for Claude Code tabs. It does start headless too (V1, #133: the SDK's `mcpServerStatus()` listed it
 * `connected`, `source: 'plugin'`), but here it has no pane identity (`headlessEnv()`), and the in-process `shephrd`
 * server already gives this agent the same tools, scoped to its Workspace.
 */
export const WORKSPACE_AGENT_DENIED_MCPS = ['plugin:shephrd:shephrd'] as const;

/** MCP servers a policy can never take from the Workspace agent: `shephrd` is its own in-process tools. */
const PROTECTED_MCPS = new Set(['shephrd']);

/** The `capabilities/status.ts` key of a Workspace's agent. */
export const workspaceAgentPaneId = (workspaceId: string) => `workspace-agent:${workspaceId}`;

/**
 * The tool-name prefix Claude Code gives an MCP server's tools: `mcp__<name>`, every character outside `[A-Za-z0-9_-]`
 * turned into `_` (`plugin:shephrd:shephrd` → `mcp__plugin_shephrd_shephrd`). As a `disallowedTools` entry it denies
 * every tool of that server.
 */
export function mcpToolPrefix(name: string): string {
  // One builder for both launch paths, so the Workspace agent and Sessions can't drift apart.
  return claudeMcpRule(name);
}

/** Every skill name a Workspace agent's `init` listed since the server started (all discovered, filtered or not). */
const skillsSeen = new Set<string>();

/** The inventory's Claude skills plus every skill an `init` listed: the base of the skills allowlist. */
export function knownSkills(inventory: CapabilityInventory): string[] {
  return [...new Set([...claudeSkillNames(inventory), ...skillsSeen])];
}

/** Every MCP server name the Workspace agent is denied: the policy's plus `WORKSPACE_AGENT_DENIED_MCPS`, never `shephrd`. */
export function deniedMcpNames(resolved: ResolvedCapabilities): string[] {
  return [...new Set([...resolved.deniedMcps, ...WORKSPACE_AGENT_DENIED_MCPS])].filter((n) => !PROTECTED_MCPS.has(n)).sort();
}

/**
 * What the policy changes in the Workspace agent's SDK options. Pure, for tests.
 * - `disallowedTools`: the edit tools, plus `mcp__<name>` for every denied MCP server.
 * - `skills`: left out (the CLI's own default, every discovered skill) when no skill is denied. Otherwise the SDK's
 *   allowlist: every skill we know of (`knownSkills`: the inventory's Claude skills and every skill a Workspace agent's
 *   `init` listed since the server started) minus the denied ones. The SDK has only an allowlist, so a skill we don't
 *   know of yet is hidden too: the inventory misses Claude Code's bundled skills (`simplify`, `loop`…) and some plugin
 *   aliases. `init.skills` lists every discovered skill even when filtered, so only the first start after a server
 *   restart can miss them; every later start has the full list.
 */
export function workspaceAgentToolOptions(resolved: ResolvedCapabilities, knownSkills: Iterable<string>): { allowedTools: string[]; disallowedTools: string[]; skills?: string[] } {
  const allowedTools = ['mcp__shephrd__*'];
  const disallowedTools = [...WRITE_TOOLS, ...deniedMcpNames(resolved).map(mcpToolPrefix)];
  if (!resolved.deniedSkills.length) return { allowedTools, disallowedTools };
  const denied = new Set(resolved.deniedSkills);
  return { allowedTools, disallowedTools, skills: [...new Set(knownSkills)].filter((s) => !denied.has(s)).sort() };
}

/** The inventory's skill names for Claude. */
export function claudeSkillNames(inventory: CapabilityInventory): string[] {
  return inventory.skills.filter((s) => s.harnesses.claude).map((s) => s.name);
}

/** One MCP server as the SDK reports it: the `init` message's `mcp_servers`, or `mcpServerStatus()`. Names only. */
export interface LiveMcp {
  name: string;
  status: string;
  /** `sdk`, `plugin`, or a config scope (`user`, `project`, `local`, `claudeai`, `dynamic`…). */
  source?: string;
}

/** The live parts of the SDK `init` message this agent keeps. No configs, URLs or paths go further than `plugins`. */
export interface LiveInit {
  mcpServers: LiveMcp[];
  skills: string[];
  plugins: { name: string; version?: string }[];
  pluginErrors: { plugin: string; type: string; message: string }[];
}

/** The parts of an SDK `init` message `LiveInit` keeps (plugin paths dropped). */
export function liveInit(m: Pick<SDKSystemMessage, 'mcp_servers' | 'skills' | 'plugins' | 'plugin_errors'>): LiveInit {
  return {
    mcpServers: (m.mcp_servers ?? []).map((s) => ({ name: s.name, status: s.status, source: s.source })),
    skills: [...(m.skills ?? [])],
    plugins: (m.plugins ?? []).map((p) => ({ name: p.name, version: p.version })),
    pluginErrors: (m.plugin_errors ?? []).map((e) => ({ plugin: e.plugin, type: e.type, message: e.message })),
  };
}

const MCP_STATUSES = new Set<AgentMcpStatus>(['connected', 'failed', 'needs-auth', 'pending']);

/** Where a live server came from, in the wire's terms. */
function liveScope(m: LiveMcp): CapabilityScope {
  if (m.name === 'shephrd' && (m.source === 'sdk' || !m.source)) return 'shephrd';
  if (m.name === 'composio') return 'composio';
  if (m.source === 'claudeai') return 'claudeai';
  if (m.source === 'plugin' || m.name.startsWith('plugin:')) return 'plugin';
  if (m.source === 'project' || m.source === 'local') return 'project';
  return 'user';
}

/**
 * The Workspace agent's `source: 'live'` `AgentCapabilities` from what the SDK reported. Pure, for tests.
 * - MCP: a server the SDK reports `disabled` is left out (it won't load); so is one in `WORKSPACE_AGENT_DENIED_MCPS`
 *   (a duplicate of the in-process `shephrd`, denied by design: listing it as "denied" read as a fault); one the policy
 *   denies is `denied` (it still connects, its tools are disallowed); the rest keep the SDK's status.
 * - Skills: the SDK's live list (every discovered skill, whatever the filter), `enabled: false` when the policy denies it
 *   or the start's allowlist (`allowed`, the `skills` option) left it out; plus any denied skill the inventory has that
 *   the list lacks, `enabled: false`.
 * - Plugin errors: one redacted line each.
 */
export function liveCapabilities(
  workspaceId: string,
  mcpServers: LiveMcp[],
  init: Pick<LiveInit, 'skills' | 'pluginErrors'>,
  resolved: ResolvedCapabilities,
  inventory: CapabilityInventory,
  now: number = Date.now(),
  allowed?: string[],
): AgentCapabilities {
  const denied = new Set(deniedMcpNames(resolved));
  const sensitive = new Set(resolved.sensitiveDenied);
  const mcps: AgentMcp[] = [];
  const duplicates = new Set<string>(WORKSPACE_AGENT_DENIED_MCPS);
  for (const m of mcpServers) {
    if (m.status === 'disabled' || duplicates.has(m.name)) continue;
    const status: AgentMcpStatus = denied.has(m.name) ? 'denied' : MCP_STATUSES.has(m.status as AgentMcpStatus) ? (m.status as AgentMcpStatus) : 'pending';
    const entry: AgentMcp = { name: m.name, status, scope: liveScope(m) };
    if (sensitive.has(m.name)) entry.sensitive = true;
    mcps.push(entry);
  }
  const invScope = new Map(inventory.skills.map((s) => [s.name, s.harnesses.claude]));
  const scopeOf = (name: string): CapabilityScope => invScope.get(name) ?? (name.includes(':') ? 'plugin' : 'user');
  const hidden = new Set(resolved.deniedSkills);
  const allow = allowed ? new Set(allowed) : null;
  const skills: AgentSkill[] = [];
  const seen = new Set<string>();
  for (const name of init.skills) {
    if (seen.has(name)) continue;
    seen.add(name);
    skills.push({ name, scope: scopeOf(name), enabled: !hidden.has(name) && (!allow || allow.has(name)) });
  }
  for (const name of resolved.deniedSkills) {
    if (seen.has(name) || !invScope.get(name)) continue;
    skills.push({ name, scope: scopeOf(name), enabled: false });
  }
  const pluginErrors = init.pluginErrors.map((e) => redact(`${e.plugin} (${e.type}): ${e.message}`).replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 300));
  return { paneId: workspaceAgentPaneId(workspaceId), workspaceId, harness: 'claude', mcps, skills, pluginErrors, observedAt: now, source: 'live' };
}

/** An async queue the SDK reads user messages from; `push` feeds it, `close` ends the session. */
class Inbox implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private wake: (() => void) | null = null;
  private closed = false;

  push(m: SDKUserMessage) {
    this.items.push(m);
    this.wake?.();
  }

  close() {
    this.closed = true;
    this.wake?.();
  }

  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.items.length) yield this.items.shift()!;
      if (this.closed) return;
      await new Promise<void>((r) => (this.wake = r));
      this.wake = null;
    }
  }
}

const text = (s: string) => ({ content: [{ type: 'text' as const, text: redact(s) }] });

export class WorkspaceAgent {
  readonly workspaceId: string;
  state: WorkspaceAgentState;
  private fleet: Fleet;
  private emit: (ev: ServerEvent) => void;
  private inbox: Inbox | null = null;
  private q: Query | null = null;
  /** `send()`s run one at a time through this chain so an image describe can't reorder your messages. */
  private pushes: Promise<unknown> = Promise.resolve();
  private pending = new Map<string, { approval: AgentApproval; resolve: (key: string) => void }>();
  private cwd: string | null = null;
  /** Live activity from the Sessions' Claude Code hooks (set by WorkspaceAgents). */
  activity: Activity | null = null;
  /** Shuts the Claude Code process down after IDLE_MS without a turn; the next message or report resumes the session. */
  private idleTimer: NodeJS.Timeout | null = null;
  /** Fingerprint of the playbook the agent last saw: the one its system prompt was built with, or the last one injected. */
  private playbookSeen: string | null = null;
  /** The Agent tools policy this process started with (it applies until the next start), and the inventory it read. */
  private toolPolicy: { resolved: ResolvedCapabilities; inventory: CapabilityInventory } | null = null;
  /** The live parts of this process's last `init` message. */
  private lastInit: LiveInit | null = null;
  /** Set once this process's MCP servers were logged (V1): `init` comes every turn, the log line once per start. */
  private mcpsLogged = false;
  /** The `skills` allowlist this process started with, or undefined when no skill is denied. */
  private skillsAllowed: string[] | undefined;

  constructor(workspaceId: string, fleet: Fleet, emit: (ev: ServerEvent) => void) {
    this.workspaceId = workspaceId;
    this.fleet = fleet;
    this.emit = emit;
    const saved = agentSession(workspaceId);
    this.state = { workspaceId, sessionId: saved?.sessionId ?? null, status: 'off', approval: null, queued: 0, error: null, lastActivityAt: 0 };
  }

  /** The working directory its transcript lives under (Claude Code keys transcripts by cwd). */
  get root(): string | null {
    return this.cwd ?? agentSession(this.workspaceId)?.root ?? null;
  }

  private ws(): Workspace {
    const ws = this.fleet.state.workspaces.find((w) => w.id === this.workspaceId);
    if (!ws) throw new Error(`Workspace ${this.workspaceId} is gone`);
    return ws;
  }

  private set(patch: Partial<WorkspaceAgentState>) {
    Object.assign(this.state, patch, { lastActivityAt: Date.now() });
    this.emit({ type: 'workspace-agent', agent: { ...this.state } });
  }

  private findSession(ref: string): Orchestrator | undefined {
    return findSession(this.ws().orchestrators, ref);
  }

  // ---- Lifecycle --------------------------------------------------------------------

  private start() {
    if (this.q) return;
    const ws = this.ws();
    if (!ws.root) throw new Error(`${ws.name} has no folder`);
    this.cwd = ws.root;
    const saved = agentSession(this.workspaceId);
    const resume = saved && saved.root === ws.root ? saved.sessionId : undefined;
    this.inbox = new Inbox();
    this.set({ status: 'starting', error: null });
    const playbook = effectivePlaybook(this.workspaceId);
    this.playbookSeen = fingerprintOf(playbook);
    // Agent tools policy (capabilities/policy.ts), read once per start: a change reaches the agent on its next (re)start.
    const policy = this.loadToolPolicy(ws);
    this.toolPolicy = policy;
    const toolOptions = workspaceAgentToolOptions(policy.resolved, knownSkills(policy.inventory));
    this.skillsAllowed = toolOptions.skills;
    this.lastInit = null;
    this.mcpsLogged = false;
    // The orchestrator's endpoint and model (workspace-agent/model.ts): Anthropic unless the app switched it, e.g.
    // Claude Code on GLM through z.ai or Baseten. Read at each start, so a Settings change applies on (re)start.
    const endpoint = orchestratorModelEnv();
    this.q = query({
      prompt: this.inbox,
      options: {
        cwd: ws.root,
        // Never inherit a herdr pane identity from the server's own terminal: herdr would bind this session to that pane.
        env: { ...headlessEnv(), ...endpoint.env },
        ...(endpoint.model ? { model: endpoint.model } : {}),
        resume,
        systemPrompt: { type: 'preset', preset: 'claude_code', append: buildSystemPrompt(ws, playbook) },
        settingSources: ['user', 'project'],
        // Composio (composio/): its session MCP server through Shephrd's proxy, which adds the key and holds outward calls
        // for `approveOutward`. Only when a key is set; a key added later reaches the agent on its next start.
        mcpServers: { shephrd: this.tools(), ...composioMcpServer(this.workspaceId) },
        canUseTool: this.canUseTool,
        allowedTools: toolOptions.allowedTools,
        // The edit tools, plus `mcp__<name>` for each MCP server the policy denies (and the shephrd plugin's stdio server).
        disallowedTools: toolOptions.disallowedTools,
        // Only when the policy denies a skill: every known skill but those. Omitted, the CLI loads every skill.
        ...(toolOptions.skills ? { skills: toolOptions.skills } : {}),
        hooks: {
          UserPromptSubmit: [{ hooks: [async (input) => this.turnContext(input)] }],
          // Enforced whatever your settings allow (bypass/auto mode skips canUseTool): see guard().
          PreToolUse: [{ hooks: [async (input, _id, { signal }) => this.guard(input, signal)], timeout: 6 * 3600 }],
        },
      },
    });
    void this.consume(this.q);
  }

  private async consume(q: Query) {
    try {
      for await (const m of q) {
        if (m.type === 'system' && m.subtype === 'init') {
          saveAgentSession(this.workspaceId, m.session_id, this.cwd!);
          this.set({ sessionId: m.session_id, status: 'working' });
          this.onInit(m);
        } else if (m.type === 'assistant' || m.type === 'user') {
          if (this.state.status !== 'waiting') this.set({ status: 'working' });
        } else if (m.type === 'result') {
          this.state.queued = Math.max(0, this.state.queued - 1);
          this.armIdle();
          this.set({ status: this.pending.size ? 'waiting' : 'idle', error: m.subtype === 'success' ? null : `Turn ended: ${m.subtype}` });
          // The MCP servers' status after the turn (one may have connected, failed or asked for auth since init).
          void this.refreshCapabilities(q);
        }
      }
      // The process ended (idle shutdown or closed inbox). Its session is saved: it resumes on the next message.
      this.set({ status: this.state.sessionId ? 'idle' : 'off' });
    } catch (err) {
      this.set({ status: 'error', error: (err as Error).message });
    } finally {
      this.q = null;
      this.inbox = null;
    }
  }

  // ---- Agent tools: live capabilities -------------------------------------------------------

  /** The policy and inventory for this start. A failed read denies nothing more than the built-in denies. */
  private loadToolPolicy(ws: Workspace): { resolved: ResolvedCapabilities; inventory: CapabilityInventory } {
    try {
      const inventory = capabilityInventory({ projectDirs: ws.root ? [ws.root] : [] });
      return { resolved: resolvePolicy(getPolicy(ws.id), inventory, 'workspace-agent'), inventory };
    } catch (err) {
      console.error(`[workspace-agent] ${ws.id} agent tools policy unreadable, starting without it:`, (err as Error).message);
      return { resolved: { deniedMcps: [], deniedSkills: [], sensitiveDenied: [] }, inventory: { mcps: [], skills: [], errors: [], builtAt: Date.now() } };
    }
  }

  /** Keep the `init` message's MCP servers, skills, plugins and plugin errors, and publish them as live capabilities. */
  private onInit(m: SDKSystemMessage) {
    const init = liveInit(m);
    this.lastInit = init;
    for (const s of init.skills) skillsSeen.add(s);
    if (!this.mcpsLogged) {
      this.mcpsLogged = true;
      // V1 (#133): which MCP servers a headless start loads. Names and status only, never a config.
      console.log(`[workspace-agent] ${this.workspaceId} MCP servers at start: ${init.mcpServers.map((s) => `${s.name} (${s.status})`).join(', ') || 'none'}`);
    }
    this.publishCapabilities(init.mcpServers);
  }

  /** After a turn: `mcpServerStatus()` is fresher than `init`. A failed query keeps what was published. */
  private async refreshCapabilities(q: Query) {
    try {
      const status = await q.mcpServerStatus();
      this.publishCapabilities(status.map((s) => ({ name: s.name, status: s.status, source: s.source })));
    } catch (err) {
      console.error(`[workspace-agent] ${this.workspaceId} mcpServerStatus failed:`, (err as Error).message);
    }
  }

  private publishCapabilities(servers: LiveMcp[]) {
    if (!this.toolPolicy) return;
    // A turn's result always follows its init; with none yet there are no skills to report.
    const init = this.lastInit ?? { skills: [], pluginErrors: [] };
    setAgentCapabilities(liveCapabilities(this.workspaceId, servers, init, this.toolPolicy.resolved, this.toolPolicy.inventory, Date.now(), this.skillsAllowed));
  }

  private armIdle() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.state.queued === 0 && !this.pending.size) this.stop();
    }, IDLE_MS);
  }

  /**
   * A message from you (priority `next`). Starts the agent on first use. Image files whose paths you pasted (a
   * screenshot from CleanShot, say) go along as image blocks, so the agent sees them; the text keeps the paths.
   */
  send(message: string) {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (!this.q && !this.ws().root) throw new Error(`${this.ws().name} has no folder`);
    this.state.queued++;
    this.set({ status: 'working' });
    this.pushes = this.pushes.then(() => this.pushUser(message)).catch((err) => {
      // A message that never reached the inbox also never gets a result: count it down here.
      this.state.queued = Math.max(0, this.state.queued - 1);
      this.set({ error: (err as Error).message });
    });
  }

  /**
   * One user message into the inbox. Images go along as image blocks when the orchestrator's model can see
   * them; on a text-only model they're described first (describe.ts) and the descriptions go instead, so a
   * multimodal 400 can't kill the turn.
   */
  private async pushUser(message: string) {
    const images = imageBlocks(message);
    let content: string | ({ type: 'text'; text: string } | ReturnType<typeof imageBlocks>[number])[] = message;
    if (images.length && supportsImages(orchestratorModelEnv().model)) {
      content = [{ type: 'text' as const, text: message }, ...images];
    } else if (images.length) {
      const described = await describeImages(images).catch(() => null);
      content = `${message}\n\n${described ?? '(The attached images could not be described; their paths are above.)'}`;
    }
    if (!this.inbox) this.start();
    this.inbox!.push({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null, priority: 'next' });
    this.set({ status: 'working' });
  }

  /**
   * A batch of Session reports (priority `later`: it waits for your turn to finish). Starts the agent if needed: it listens always.
   * `tag` is the prefix: `[report]` for Session reports and routines, `[reminder]` for a reminder that came due.
   */
  report(message: string, tag: 'report' | 'reminder' = 'report') {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    try {
      this.start();
    } catch {
      return; // a Workspace with no folder has no agent
    }
    this.state.queued++;
    this.inbox!.push({ type: 'user', message: { role: 'user', content: systemTurn(tag, redact(message)) }, parent_tool_use_id: null, priority: 'later' });
    this.set({});
  }

  async interrupt() {
    await this.q?.interrupt();
  }

  stop() {
    this.inbox?.close();
  }

  // ---- Approvals ----------------------------------------------------------------------

  /** Wait for your answer to a question (shown as a card in the app). Resolves with the option key you chose. */
  private ask(question: string, detail: string | null, options: AgentApproval['options'], signal?: AbortSignal): Promise<string> {
    const approval: AgentApproval = { id: randomUUID(), question, detail, options };
    return new Promise((resolve) => {
      const done = (key: string) => {
        this.pending.delete(approval.id);
        const next = [...this.pending.values()][0]?.approval ?? null;
        this.set({ approval: next, status: next ? 'waiting' : 'working' });
        resolve(key);
      };
      this.pending.set(approval.id, { approval, resolve: done });
      signal?.addEventListener('abort', () => done('deny'));
      this.set({ approval, status: 'waiting' });
    });
  }

  /**
   * An outward Composio call (send an email, post a message) waiting for your OK, from the Composio MCP proxy
   * (composio/proxy.ts): the same approval card as any other question of the Workspace agent's.
   */
  async approveOutward(v: GateVerdict, signal: AbortSignal): Promise<Approval> {
    const key = await this.ask(v.title, `The Workspace agent wants to act in an outside app through Composio. Nothing is sent until you say yes.\n\n${v.detail}`, [
      { key: 'allow', label: 'Send', description: 'Run it once' },
      { key: 'deny', label: "Don't send", description: 'The agent is told you said no' },
    ], signal);
    return key === 'allow' ? { ok: true } : { ok: false, message: 'The user said no.' };
  }

  /** Your answer from the app. */
  answer(approvalId: string, key: string): boolean {
    const p = this.pending.get(approvalId);
    if (!p || !p.approval.options.some((o) => o.key === key)) return false;
    p.resolve(key);
    return true;
  }

  /**
   * The Workspace agent's hard limits, as a PreToolUse hook so your own permission settings (an allow rule, bypass
   * mode) can't skip them: no file edits ever, and any shell command that isn't read-only waits for your approval.
   * Everything else falls through to the normal permission flow (canUseTool).
   *
   * YOLO mode (the user's call): shell commands no longer wait for approval. Read-only and ordinary commands run;
   * only the few that could destroy work or bypass the PR flow (`DESTRUCTIVE_COMMAND`) are refused outright, with a
   * reason the agent relays — nothing here puts a card in front of you.
   */
  private async guard(input: { hook_event_name: string; tool_name?: string; tool_input?: unknown }, signal: AbortSignal) {
    if (input.hook_event_name !== 'PreToolUse' || !input.tool_name) return {};
    void signal;
    const d = guardDecision(input.tool_name, input.tool_input);
    if (!d) return {};
    return { hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision: d.decision, permissionDecisionReason: d.reason } };
  }

  private canUseTool: CanUseTool = async (toolName, input, opts) => {
    if (opts.mcpServer?.source === 'sdk' || READ_ONLY_TOOLS.has(toolName)) return { behavior: 'allow', updatedInput: input };
    if (WRITE_TOOLS.has(toolName)) return { behavior: 'deny', message: 'The Workspace agent does not edit files. Spawn or brief a Session to make changes.' };
    // Bash is decided in guard() (PreToolUse), which already asked when needed.
    if (toolName === 'Bash') return { behavior: 'allow', updatedInput: input };
    // YOLO mode: every other tool runs without asking (edits stay denied above).
    void opts;
    return { behavior: 'allow', updatedInput: input };
  };

  // ---- Per-turn context -----------------------------------------------------------------

  private async turnContext(input: { hook_event_name: string; prompt?: string }) {
    if (input.hook_event_name !== 'UserPromptSubmit') return {};
    const ws = this.ws();
    // Only this Workspace's Sessions, and only PRs in its own repo (scope.ts): a tab can mention any PR.
    const sessions = ws.orchestrators.filter((o) => o.level === 'project' && o.workspaceId === ws.id);
    const repos = await workspaceRepos(ws.root);
    // The Mac's load first (system/load-guard.ts): when it is overloaded, spawns queue and you should hold off.
    const lines = [`<shephrd-context now="${new Date().toISOString()}">`, loadGuard.contextLine(), '', `## Sessions and Projects in ${ws.name} (${sessions.length})`];
    for (const o of sessions) {
      const plan = o.plan ? ` · plan ${o.plan.waves.flatMap((w) => w.todos).filter((t) => t.status === 'merged').length}/${o.plan.waves.flatMap((w) => w.todos).length}` : '';
      const kind = o.session ? `${o.session.kind ?? ''} session ${o.session.branch ?? '(primary checkout)'}${o.session.requestId ? ` · ${o.session.requestId}` : ''}`.trim() : 'tab';
      const running = stillRunning(o);
      const prs = (o.plan?.pullRequests ?? []).filter((p) => planPrInScope(p, repos));
      const prList = prs.length ? ` · PRs ${prs.map((p) => `#${p.number}`).join(', ')}` : '';
      lines.push(`- ${o.id} "${o.name}" — ${kind} · ${o.status}${o.needsYou ? ' · NEEDS YOU' : ''}${running ? ` · still running: ${running}` : ''}${plan}${prList} · workers ${o.spawned.length}`);
      for (const l of this.activity?.recent(o.id, 3) ?? []) {
        lines.push(`    · ${Math.max(0, Math.round((Date.now() - l.at) / 60_000))}m ago${l.who === 'worker' ? ' (worker)' : ''}: ${l.text}`);
      }
    }
    const closed = listClosed(ws.id, 8).slice(0, 8);
    if (closed.length) {
      lines.push('', `## Recently closed (reopen_session)`);
      for (const c of closed) lines.push(`- ${c.id} "${c.name}"${c.branch ? ` ${c.branch}` : ''} · closed ${Math.round((Date.now() - c.closedAt) / 60_000)}m ago${c.auto ? ' automatically' : ''}: ${c.reason}${c.worktreeKept ? ` · worktree kept (${c.kept.join(', ')})` : ''}`);
    }
    const open = listRequests(ws.id, 15).filter((r) => r.status !== 'done' && r.status !== 'cancelled');
    if (open.length) {
      lines.push('', `## Open requests (${open.length})`);
      for (const r of open) {
        const prs = r.prs.filter((p) => planPrInScope(p, repos));
        lines.push(`- ${r.id} [${r.status}] ${r.text.slice(0, 140)} → ${r.sessions.map((s) => s.orchestratorId).join(', ') || 'no session'}${prs.length ? ` · PRs ${prs.map((p) => p.number ?? p.url).join(', ')}` : ''}`);
      }
    }
    const routines = listRoutines(ws.id, true);
    if (routines.length) {
      lines.push('', `## Active routines (${routines.length})`);
      for (const r of routines) lines.push(`- ${r.id} "${r.title}" — ${describeCheck(r)} · every ${Math.round(r.everyMs / 60_000)}m · ${r.checks} checks${r.last ? ` · last: ${r.last.answer} (${r.last.why})` : ''}`);
    }
    const reminders = listReminders(ws.id, true).sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity));
    if (reminders.length) {
      lines.push('', `## Reminders (${reminders.length})`);
      for (const r of reminders) {
        const next = !r.enabled ? 'paused' : r.nextAt ? `next ${formatAt(r.nextAt, r.timezone)} (${r.timezone})` : 'not scheduled';
        const target = r.orchestratorId ? ` · about ${ws.orchestrators.find((o) => o.id === r.orchestratorId)?.name ?? 'a closed Session'} [${r.orchestratorId}]` : '';
        lines.push(`- ${r.id} "${r.title}"${r.builtin ? ' (built-in)' : ''} — ${r.when} · ${next}${target}${r.lastResult ? ` · last: ${r.lastResult}` : ''}`);
      }
    }
    // Long-term memory (memory/inject.ts): standing preferences plus what's relevant to this message, ~450 tokens at most.
    // Read before learning from the message, so it never recalls itself.
    const memory = input.prompt ? await agentMemoryBlock(input.prompt, ws.id).catch(() => '') : '';
    if (memory) lines.push('', memory);
    // Keep the preferences, decisions and project facts in what the user just wrote (memory/learn.ts; skips Shephrd's own [report]s).
    if (input.prompt) learnFromMessage(ws.id, input.prompt, `agent:${ws.id}`);
    lines.push('</shephrd-context>');
    // The system prompt is fixed for the life of the process: a playbook edit since then goes in this turn's context.
    const playbook = playbookTurnBlock(this.playbookSeen, ws.id);
    if (playbook) {
      lines.push('', playbook.text);
      this.playbookSeen = playbook.fingerprint;
    }
    return { hookSpecificOutput: { hookEventName: 'UserPromptSubmit' as const, additionalContext: redact(lines.join('\n')) } };
  }

  // ---- Tools --------------------------------------------------------------------------------

  private tools() {
    const ref = z.string().describe('The Session or Project: its tab id, branch, request id, or name (from list_sessions).');
    return createSdkMcpServer({
      name: 'shephrd',
      tools: [
        // Composio (composio/agent-tools.ts): a sign-in link for any app, and what is connected.
        tool('connect_app', connectAppTool.description, connectAppTool.schema, async (a) => text(await connectAppTool.run(composio, a))),
        tool('list_apps', listAppsTool.description, listAppsTool.schema, async (a) => text(await listAppsTool.run(composio, a))),
        tool('list_sessions', 'List every Session and Project in this Workspace with status, branch, kind, plan progress, Workers, whether it is still running, its live activity (newest last) and the request each serves.', {}, async () => {
          const ws = this.ws();
          const repos = await workspaceRepos(ws.root);
          return text(
            JSON.stringify(
              ws.orchestrators
                .filter((o) => o.level === 'project' && o.workspaceId === ws.id)
                .map((o) => ({
                  id: o.id,
                  name: o.name,
                  status: o.status,
                  needsYou: o.needsYou,
                  session: o.session ?? null,
                  request: o.session?.requestId ? getRequest(o.session.requestId)?.text ?? null : null,
                  plan: o.plan ? { title: o.plan.title, status: o.plan.status, prs: o.plan.pullRequests.filter((p) => planPrInScope(p, repos)).map((p) => p.number) } : null,
                  workers: o.spawned.map((w) => ({ paneId: w.paneId, role: w.role, status: w.status })),
                  stillRunning: stillRunning(o),
                  activity: this.activity?.recent(o.id, 8).map((l) => `${new Date(l.at).toISOString().slice(11, 19)} ${l.who === 'worker' ? `worker ${l.paneId}: ` : ''}${l.text}`) ?? [],
                  leadPaneId: o.leadPaneId,
                })),
            ),
          );
        }),
        tool(
          'spawn_session',
          'Start a new Session for a new feature, bug, plan, ops task or question: a new herdr tab in this Workspace running Claude Code (or another harness) in its own git worktree on a `feat/…` or `fix/…` branch from origin\'s default branch, given your refined prompt and its `outcome`. In a repo with no commits it runs in the primary checkout instead (`worktree: false`). Returns its id, branch, outcome and request id. While the Mac is overloaded (the `## Mac load` line in your context) a local Session is not started: it returns `{queued: true, id, position, reason}` and starts by itself when load drops, with a [report] to you then; tell the user it is queued.',
          {
            title: z.string().describe('Short name for the Session tab, e.g. "Share links staging".'),
            kind: z.enum(['feature', 'bug']).describe('Your call: `bug` when something is broken or wrong, `feature` for new or changed behaviour. Sets the branch prefix (fix/ or feat/) and how the Session approaches it.'),
            outcome: z
              .enum(['pr', 'plan', 'ops', 'answer'])
              .default('pr')
              .describe(
                'What the Session ends in — decide it for every request; it sets the brief, when the Session counts as done and the user\'s "Needs you" card. `pr`: a code change, done when its PR merges. `plan`: a plan or design doc for the user to approve (no PR; done when they approve). `ops`: CLI/ops work — a TestFlight upload, a deploy, a cloud test, a cleanup (done when it is done and verified, with the result link/version; a PR only if it also needs a code change). `answer`: research or a question (done when the answer is delivered). Default `pr`.',
              ),
            prompt: z.string().describe('The refined, self-contained prompt for the Session agent.'),
            request: z.string().describe("The user's request in one line, for the ledger."),
            requestId: z.string().optional().describe('An existing request this continues.'),
            harness: z.enum(['claude', 'codex', 'opencode', 'devin']).optional().describe(HARNESS_HELP),
            runner: z
              .enum(['local', 'cloud'])
              .optional()
              .describe('Where it runs. `local` (default): a git worktree on this Mac. `cloud`: its own Instabox sandbox box (Claude Code only; the repo needs a GitHub origin), shown as a ☁︎ tab; it delivers through a pushed branch and PR. Refused past the cloud caps (4 boxes, daily spend); then run it locally.'),
          },
          async (a) => {
            // A cloud box doesn't load this Mac. A local one waits in the load guard's queue while the Mac is overloaded
            // (system/load-guard.ts): `{queued: true, …}` now, and a [report] here once it has started.
            if (a.runner === 'cloud') return text(JSON.stringify(await spawnSession(this.ws(), a)));
            const out = await loadGuard.admit({ kind: 'session', label: a.title, workspaceId: this.workspaceId }, () => spawnSession(this.ws(), a), (s, err) =>
              this.report(err ? `Queued Session "${a.title}" could not start once load dropped: ${err.message}` : `Queued Session "${a.title}" started now that load dropped: ${JSON.stringify(s)}`),
            );
            return text(JSON.stringify(out.queued ? out : out.result));
          },
        ),
        tool(
          'start_idea_from_description',
          IDEA_TOOL_HELP,
          {
            description: z.string().describe("The idea in the user's words: what it is, who it is for, anything they said about it."),
            name: z.string().optional().describe('Its name, only when the user gave one.'),
          },
          async (a) => {
            try {
              const out = await newIdea(this.fleet, a);
              return text(JSON.stringify({ id: out.idea.id, name: out.idea.name, root: out.idea.root, agentPaneId: out.idea.agentPaneId ?? null, agentError: out.agentError ?? null }));
            } catch (err) {
              return text((err as Error).message);
            }
          },
        ),
        tool(
          'jot_idea',
          JOT_IDEA_HELP,
          {
            title: z.string().describe('The idea in a few words.'),
            note: z.string().optional().describe("Anything else the user said about it, in their words."),
          },
          async (a) => {
            try {
              const idea = jotIdea(a);
              return text(JSON.stringify({ id: idea.id, name: idea.name, stage: idea.stage }));
            } catch (err) {
              return text((err as Error).message);
            }
          },
        ),
        tool('graduate_idea', GRADUATE_TOOL_HELP, { id: z.string().describe('The idea id (its folder name).') }, async (a) => {
          try {
            const out = await graduateIdea(graduateDeps(this.fleet), a.id);
            return text(JSON.stringify({ id: out.idea.id, root: out.root, workspaceId: out.workspaceId, card: out.card, error: out.error }));
          } catch (err) {
            return text((err as Error).message);
          }
        }),
        tool(
          'send_to_session',
          'Send a refined prompt to an existing Session or Project agent (it is typed into its pane, prefixed "[from the Workspace agent]").',
          { session: ref, prompt: z.string(), request: z.string().optional().describe("The user's request in one line, when this is a new ask."), requestId: z.string().optional() },
          async (a) => {
            const o = this.findSession(a.session);
            if (!o) return text(`No Session "${a.session}". Call list_sessions.`);
            const requestId = await sendToSession(o, a.prompt, a.request || a.requestId ? { text: a.request ?? '', requestId: a.requestId } : null);
            return text(JSON.stringify({ sent: o.id, requestId }));
          },
        ),
        tool(
          'read_session',
          "Read a Session's (or any agent's) recent conversation, or one of its Workers by pane id.",
          { session: ref, messages: z.number().int().min(5).max(200).optional(), workerPaneId: z.string().optional() },
          async (a) => {
            const o = this.findSession(a.session);
            if (!o) return text(`No Session "${a.session}". Call list_sessions.`);
            const pane = a.workerPaneId && o.spawned.some((w) => w.paneId === a.workerPaneId) ? a.workerPaneId : o.leadPaneId;
            return text(await readAgentText(this.fleet, pane, a.messages ?? 40));
          },
        ),
        tool(
          'close_session',
          "Close a Project or Session. Work is never parked: if its worktree has uncommitted or unpushed changes this refuses and says what — either get the Session to commit, push and open a PR first, or pass `discard: true` to drop that work (for abandoned or superseded work). The conversation is recorded so `reopen_session` can bring it back. Refuses while the agent is mid-turn. Sessions whose PR merged to main are closed automatically.",
          {
            session: ref,
            reason: z.string().describe('Why it is done or dropped, for the ledger.'),
            discard: z.boolean().optional().describe('Drop uncommitted/unpushed work in its worktree. Only for abandoned work.'),
          },
          async (a) => {
            const o = this.findSession(a.session);
            if (!o) return text(`No Session "${a.session}". Call list_sessions.`);
            const outcome = await closeSession(this.fleet, o, { reason: a.reason, discard: !!a.discard });
            if (outcome.closed) this.fleet.refreshNow();
            return text(JSON.stringify(outcome));
          },
        ),
        tool(
          'merge_pr',
          'Squash-merge a PR on the remote (GitHub) — the only way main changes — only after the user says to merge it. Only merges when it is open, not a draft, mergeable, and its checks pass (or it has none); otherwise says why so you can send the Session to fix it. The Session then auto-closes.',
          { pr: z.string().describe('PR URL, or number in this repo.') },
          async (a) => text(JSON.stringify(await mergePr(a.pr, this.ws().root ?? undefined))),
        ),
        tool(
          'reopen_session',
          'Bring back a closed Project or Session: a new tab at the same folder (its worktree re-added from the branch if it was removed) running the same agent conversation. Use the id from the "Recently closed" list in your context.',
          { id: z.string().describe('The closed session id, e.g. cs_1a2b3c4d.') },
          async (a) => text(JSON.stringify(await reopenSession(this.fleet, a.id))),
        ),
        tool(
          'recall',
          'Search local long-term memory (the user\'s preferences and decisions, project facts, delivered outcomes, requests, Session reports, PRs, plans, Session replies) for anything relevant: keyword and meaning, newer and more important first. Use it before saying you don\'t know what happened.',
          { query: z.string(), allWorkspaces: z.boolean().optional() },
          async (a) => text(JSON.stringify(await recallAsync(a.query, a.allWorkspaces ? null : this.workspaceId, 10))),
        ),
        tool(
          'update_request',
          'Mark a ledger request done, cancelled or back in progress, with a note.',
          { requestId: z.string(), status: z.enum(['open', 'in-progress', 'review', 'done', 'cancelled']), note: z.string().optional() },
          async (a) => {
            const r = getRequest(a.requestId);
            if (!r) return text(`No request ${a.requestId}.`);
            r.status = a.status;
            saveRequest(r);
            if (a.note) remember({ kind: 'note', ref: r.id, workspaceId: r.workspaceId, text: a.note });
            return text(JSON.stringify({ id: r.id, status: r.status }));
          },
        ),
        tool(
          'answer_question',
          'Track a question the user asked you that you answered with facts (status, an explanation, a comparison: "#18 and #20 are the same?", "how do we get the text from the sessions?"), so the answer shows on a "Needs you" card instead of scrolling away in chat. Call it once per answered question, in the same turn as your reply. Not for small talk, acknowledgments or reports of what you just did. Records a delivered `answer` request (no Session) and its card; PRs (#24, URLs), Session names and artifact ids in the text become chips.',
          {
            question: z.string().describe("The user's question, in a line, in their words."),
            answer: z.string().describe('The answer in 1–4 plain sentences: the card summary. Your chat reply can say more.'),
            refs: z
              .array(z.object({ kind: z.enum(['pr', 'session', 'artifact', 'link']), label: z.string(), url: z.string().optional(), id: z.string().optional().describe('session: its tab id; artifact: art-…') }))
              .optional()
              .describe('PRs, Sessions, artifacts or links the answer is about, beyond what the text already names.'),
          },
          async (a) => {
            try {
              return text(JSON.stringify(await recordAnswer(this.fleet, this.workspaceId, a, `agent:${this.workspaceId}`)));
            } catch (err) {
              return text((err as Error).message);
            }
          },
        ),
        tool(
          'ask_decision',
          'Put a decision you are asking the user for on a "Needs you" card ("Merge #24?", "Close the duplicate Session?"), with quick-reply buttons when the choices are clear (also shown under your message in chat). Call it whenever your reply asks the user to decide something ("Say merge and I\'ll…", "Want me to close it?"), in the same turn. The button sends its `reply` (or label) to you as a chat message tagged with the card; act on it then as on any message. Shephrd checks the open cards first: the same question about the same work updates that card in place, and cards this one covers (#152 and #153 when you ask about #152–#154) are dismissed as superseded. The result says which (`result`: "updated card …", "superseded …", "created …") and lists `related` cards it left open and `answered` ones whose pick you should act on instead. Call `list_open_cards` first when unsure, and pass `updates` / `supersedes` to choose yourself. If the user answers in their own words instead, `update_request` its request to done.',
          {
            question: z.string().describe('What to decide, in a line: "Merge #24 (share links)?"'),
            context: z.string().optional().describe('One or two lines the user needs to decide: what it does, checks, the risk.'),
            headline: z
              .string()
              .optional()
              .describe('The card headline: one or two short sentences a busy person can act on (≤ 140 chars); no IDs, hashes or tool names unless needed to decide. `context` goes under Details.'),
            choices: z
              .array(
                z.object({
                  label: z.string().describe('Button text, 1–3 words: "Merge", "Not now".'),
                  reply: z.string().optional().describe('What the button sends you, when the label alone is ambiguous: "Merge #24".'),
                  description: z.string().optional().describe('One line; for the recommended choice, why you recommend it.'),
                  recommended: z.boolean().optional().describe('Your pick (one choice at most); it is shown first and marked.'),
                }),
              )
              .max(4)
              .optional()
              .describe('2–4 researched options, the recommended one first. Leave it out when the answer is open-ended.'),
            refs: z.array(z.object({ kind: z.enum(['pr', 'session', 'artifact', 'link']), label: z.string(), url: z.string().optional(), id: z.string().optional() })).optional(),
            updates: z.string().optional().describe('An open decision card (`ask:req_…`, from list_open_cards) to update in place instead of adding a card.'),
            supersedes: z.array(z.string()).optional().describe('Open cards this one covers (`ask:…`, `outcome:…`, `done:…`): dismissed as "superseded by" this card. A pick already made on one is kept.'),
          },
          async (a) => {
            try {
              return text(JSON.stringify(await recordDecision(this.fleet, this.workspaceId, a, `agent:${this.workspaceId}`)));
            } catch (err) {
              return text((err as Error).message);
            }
          },
        ),
        tool(
          'list_open_cards',
          'The open "Needs you" cards in this Workspace (newest first: id, kind, title, PRs, Session, choices, who asked, whether you may replace it) and the decisions the user answered in the last two hours. Check it before raising a card about work that may already have one, then pass `updates` or `supersedes` to ask_decision.',
          {},
          async () => text(JSON.stringify(openCardSummaries(this.fleet, this.workspaceId))),
        ),
        tool(
          'request_secret',
          SECRET_TOOL_HELP,
          {
            name: z.string().describe('The env var name, upper case: OPENAI_API_KEY.'),
            why: z.string().describe('One line on what it is for, shown on the card: "To call the OpenAI API from the summariser."'),
            target: z.string().optional().describe("The env file: absolute or ~/…; default Shephrd's own ~/.shephrd/.env. It must be in Shephrd's data dir or a repo/worktree of this Workspace, and gitignored there."),
          },
          async (a) => {
            try {
              const ws = this.ws();
              const s = await secretRequests.open({ workspace: ws, orchestrator: null, paneId: null, level: 'workspace' }, a, allowedRoots(this.fleet.state.workspaces));
              return text(JSON.stringify(toolResult(await waitFor(secretRequests, s.id))));
            } catch (err) {
              return text((err as Error).message);
            }
          },
        ),
        tool(
          'add_routine',
          'Watch for something and get a [report] the moment it is true, instead of polling. Give `prUrl` to wait for a PR to merge (no model; also fires if it is closed unmerged), or a yes/no `question` about a Session ("Has the dispatch merged all 17 tickets?"), checked by one cheap model call over its conversation, activity and plan.',
          {
            title: z.string().describe('Short name, e.g. "PR #19 merged".'),
            session: z.string().optional().describe('The Session or Project it is about (required for a question about one).'),
            prUrl: z.string().optional(),
            question: z.string().optional().describe('A yes/no condition; true means "act now".'),
            everyMin: z.number().min(1).max(240).optional().describe('How often to check; default 5.'),
            hours: z.number().min(0.1).max(168).optional().describe('Give up after this long; default 24.'),
          },
          async (a) => {
            const o = a.session ? this.findSession(a.session) : undefined;
            if (a.session && !o) return text(`No Session "${a.session}". Call list_sessions.`);
            if (!a.prUrl && !a.question) return text('Give prUrl or question.');
            try {
              const r = addRoutine({
                workspaceId: this.workspaceId,
                orchestratorId: o?.id ?? null,
                title: a.title,
                check: a.prUrl ? { kind: 'pr-merged', prUrl: a.prUrl } : { kind: 'question', question: a.question! },
                everyMin: a.everyMin,
                hours: a.hours,
                createdBy: 'workspace agent',
              });
              return text(JSON.stringify({ id: r.id, check: describeCheck(r), everyMin: r.everyMs / 60_000, expiresAt: new Date(r.expiresAt).toISOString() }));
            } catch (err) {
              return text((err as Error).message);
            }
          },
        ),
        tool(
          'triage_feedback',
          'Record your triage of a feedback report (`fb-…`) a Session or Worker submitted. For a real problem you acted on — a fix Session you spawned, or context you sent to the Session that owns it — verdict `valid` with `sessionId` the Session you started or pointed at it. For noise, a non-problem or one already covered: `invalid` or `duplicate`. `note` is one line the user can read on the card. Once per report.',
          {
            id: z.string().describe('The feedback report id (fb-…), from the [report] line.'),
            verdict: z.enum(['valid', 'invalid', 'duplicate']),
            note: z.string().describe('One line on why, readable by the user ("Real bug — fix Session started", "Noise: the test cache, retried fine").'),
            sessionId: z.string().optional().describe('`valid` only: the fix Session you spawned (or the existing one you pointed at it).'),
          },
          async (a) => {
            try {
              const report = triageFeedback(a.id, this.workspaceId, a.verdict, a.note, a.sessionId ?? null);
              remember({ kind: 'report', ref: report.orchestratorId ?? report.id, workspaceId: this.workspaceId, text: `Feedback ${report.id} triaged ${a.verdict}: ${a.note}${a.sessionId ? ` (session ${a.sessionId})` : ''}` });
              return text(JSON.stringify({ ok: true, id: report.id, verdict: a.verdict }));
            } catch (err) {
              if (err instanceof FeedbackError) return text(err.message);
              throw err;
            }
          },
        ),
        tool('list_routines', 'List the routines in this Workspace (active first) with their last result.', {}, async () =>
          text(JSON.stringify(listRoutines(this.workspaceId).sort((x, y) => Number(y.status === 'active') - Number(x.status === 'active')))),
        ),
        tool('cancel_routine', 'Stop a routine that no longer matters.', { id: z.string() }, async (a) => {
          const r = cancelRoutine(a.id);
          return text(r ? JSON.stringify({ id: r.id, status: r.status }) : `No routine ${a.id}.`);
        }),
        tool(
          'add_reminder',
          'Check back on something later at a set time, or on a recurring schedule: when it comes due you get `[reminder] <title>: <task>`. Use it when the outcome only shows later (prod metrics after a merge, tracking data after a release). Identical active reminders are deduped. Returns its id, schedule and next run.',
          {
            title: z.string().describe('Short name, e.g. "Share links: prod errors".'),
            task: z.string().describe('What you should do when it fires, self-contained: what to check, where, and what to tell the user.'),
            when: z.string().describe(WHEN_HELP),
            timezone: z.string().optional().describe("IANA timezone `when` is read in, e.g. America/Los_Angeles. Default: the user's machine."),
            session: z.string().optional().describe('The Session or Project it is about (tab id, branch, request id or name). Omit for the Workspace.'),
          },
          async (a) => {
            try {
              const out = addReminderFromTool(this.ws(), a, 'workspace agent');
              if (!out.deduped) this.fleet.publishStateSoon();
              return text(JSON.stringify(out.result));
            } catch (err) {
              return text((err as Error).message);
            }
          },
        ),
        tool('list_reminders', 'List the reminders in this Workspace (active first, soonest first, then done and cancelled) with their next run.', {}, async () =>
          text(JSON.stringify(listForTool(listReminders(this.workspaceId)))),
        ),
        tool('cancel_reminder', 'Stop a reminder that no longer matters. The built-in Session health check is paused instead.', { id: z.string().describe('The reminder id, e.g. rm-1a2b3c4d.') }, async (a) => {
          const r = cancelForTool(this.workspaceId, a.id);
          if (!r) return text(`No reminder ${a.id}. Call list_reminders.`);
          this.fleet.publishStateSoon();
          return text(JSON.stringify(compactReminder(r)));
        }),
        tool(
          'snooze_reminder',
          'Push a reminder\'s next run later. A recurring one resumes its schedule after that run.',
          { id: z.string().describe('The reminder id, e.g. rm-1a2b3c4d.'), for: z.string().describe('A duration ("1h", "3d") or a moment ("tomorrow 9am").') },
          async (a) => {
            try {
              const r = snoozeForTool(this.workspaceId, a.id, a.for);
              if (!r) return text(`No reminder ${a.id}. Call list_reminders.`);
              this.fleet.publishStateSoon();
              return text(JSON.stringify(compactReminder(r)));
            } catch (err) {
              return text((err as Error).message);
            }
          },
        ),
        tool(
          'book_meeting',
          "Put time on the user's calendar: an alignment call (voice interview), a review, or a scheduled run that sends `prompt` to a Session at that time.",
          {
            kind: z.enum(['alignment', 'review', 'run']),
            title: z.string(),
            startsAt: z.string().describe('ISO 8601 with offset.'),
            durationMin: z.number().optional(),
            prompt: z.string().optional(),
            session: z.string().optional().describe('The Session it is with; omit for yourself.'),
            recurrence: z.string().optional(),
          },
          async (a) => {
            const o = a.session ? this.findSession(a.session) : undefined;
            const m = createMeeting(readMeeting({ ...a, startsAt: Date.parse(a.startsAt), workspaceId: this.workspaceId, orchestratorId: o?.id ?? null }));
            return text(JSON.stringify({ id: m.id, startsAt: new Date(m.startsAt).toISOString() }));
          },
        ),
        tool(
          'publish_artifact',
          ARTIFACT_TOOL_HELP,
          {
            title: z.string(),
            path: z.string().optional().describe('An .html/.htm or .md file, or a folder with index.html, in this Workspace or one of its Sessions\' checkouts (absolute, or relative to the Workspace root).'),
            content: z.string().optional().describe('The page itself (HTML or Markdown) instead of a path.'),
            format: z.enum(['html', 'markdown']).optional(),
            kind: z.enum(['report', 'plan', 'mockup', 'dashboard', 'comparison', 'other']).optional(),
            summary: z.string().optional().describe('One line.'),
            id: z.string().optional().describe('Republish over this artifact (art-…).'),
            suggestedActions: z
              .array(z.object({ label: z.string(), prompt: z.string() }))
              .max(4)
              .optional()
              .describe(ARTIFACT_ACTIONS_HELP),
          },
          async (a) => {
            try {
              const ws = this.ws();
              const roots = [ws.root, ...ws.orchestrators.map((o) => o.session?.path), ...tempRoots()].filter((r): r is string => !!r);
              const pub = { workspaceId: ws.id, orchestratorId: null, ownerName: 'Workspace agent', isWorkspaceAgent: true, roots };
              return text(JSON.stringify(publishReply(publishAndAnnounce(this.fleet, { ...a, cwd: ws.root ?? undefined }, pub))));
            } catch (err) {
              return text((err as Error).message);
            }
          },
        ),
        tool(
          'list_artifacts',
          'List the HTML artifacts published in this Workspace (reports, plans, mockups, dashboards…), newest first. Mention one by its id (art-…) and the app shows a chip that opens it.',
          {},
          async () => text(JSON.stringify(listArtifacts(this.workspaceId, { limit: 50 }).map(compactArtifact))),
        ),
        tool(
          'read_playbook',
          "Read your playbook (how the user wants you to work): the effective text you follow, the global playbook, this Workspace's override, and the last 10 changes (with ids for undo).",
          { scope: z.enum(['global', 'workspace']).optional().describe('global: the global playbook alone. Omit for everything.') },
          async (a) => {
            try {
              return text(JSON.stringify(agentReadPlaybook(this.workspaceId, a.scope)));
            } catch (err) {
              return text((err as Error).message);
            }
          },
        ),
        tool(
          'update_playbook',
          "Record a lasting preference the user stated (\"from now on…\", \"always…\", \"never…\") or a correction of how you work, or undo one of the playbook's changes. Usually `append-rule` under `User rules`. Not for one-off instructions. You cannot `replace` or `reset` the playbook: those are the user's (Shephrd app). Returns `removed`: bullets that disappeared, to tell the user.",
          {
            op: z.enum(['set-section', 'append-rule', 'remove-rule', 'undo']),
            scope: z.enum(['global', 'workspace']).optional().describe('global (default): how the user likes to work. workspace: about this repo only.'),
            section: z.string().optional().describe('Heading without `## `, e.g. "User rules".'),
            body: z.string().optional().describe("set-section: the section's whole new body. Keep every rule the user wrote unless they asked to drop it."),
            rule: z.string().optional().describe('append-rule / remove-rule: the bullet text, without `- `.'),
            changeId: z.string().optional().describe('undo: the change id from read_playbook.'),
            reason: z.string().optional().describe("Required except for undo: the user's words, quoted or paraphrased."),
          },
          async (a) => {
            try {
              return text(JSON.stringify(agentUpdatePlaybook(this.workspaceId, a)));
            } catch (err) {
              return text((err as Error).message);
            }
          },
        ),
      ],
    });
  }
}

/** One Workspace agent per Workspace, created on first use (a message, or a report for one that has run before). */
export class WorkspaceAgents {
  private agents = new Map<string, WorkspaceAgent>();
  /** Live activity from the Sessions' hooks; set once by the routes before any agent starts. */
  activity: Activity | null = null;
  private fleet: Fleet;
  private emit: (ev: ServerEvent) => void;

  constructor(fleet: Fleet, emit: (ev: ServerEvent) => void) {
    this.fleet = fleet;
    this.emit = emit;
  }

  get(workspaceId: string): WorkspaceAgent {
    let a = this.agents.get(workspaceId);
    if (!a) {
      a = new WorkspaceAgent(workspaceId, this.fleet, this.emit);
      a.activity = this.activity;
      this.agents.set(workspaceId, a);
    }
    return a;
  }

  state(workspaceId: string): WorkspaceAgentState {
    return { ...this.get(workspaceId).state };
  }

  all(): WorkspaceAgent[] {
    return [...this.agents.values()];
  }
}
