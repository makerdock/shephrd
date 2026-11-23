# Shephrd HTTP API

The server (`server/`) listens on `http://127.0.0.1:4848` (override with `SHEPHRD_PORT`). Every route is under
`/api`. Every write (anything that isn't GET/HEAD) must send the header `X-Shephrd: 1`. Requests whose `Host` isn't
loopback are refused. Wire types live in `packages/shared/src` (`index.ts`, `shephrd.ts`). Every timestamp is ms epoch.

## Live state

| Method | Path | Returns |
|---|---|---|
| GET | `/state` | `FleetState`. `workspaces[]` → `orchestrators[]`; each Orchestrator has `level` (`workspace` / `project`), `plan`, `agents[]` (lead first), `spawned[]` (Workers). `Workspace.workspaceAgentId` points at the Workspace agent's Orchestrator. |
| GET | `/audit` | Coverage: `{ok, herdr, shown, missing[{paneId, reason}], notes[], transcripts{paneId: ok\|pending\|missing\|terminal}}`; every herdr agent placed or explained. |
| GET | `/events` | Server-Sent Events, one JSON `ServerEvent` per `data:` line. First event is `state`. Types used by the Mac app: `state`, `messages`, `feed`, `plan`, `meetings`, `alignment`. `playbook` `{workspaceId}` follows every playbook change (re-fetch `GET /playbook`). |

## Agents (any level: Workspace agent, Project agent, Worker)

| Method | Path | Does |
|---|---|---|
| GET | `/agents/:paneId/content` | `ChannelContent` for a Lead/Co-located agent, or for a Worker pane: `{mode:'transcript', sessionId, messages}` (Claude Code JSONL, OpenCode DB) or `{mode:'terminal', text}`. |
| GET | `/agents/:paneId/screen?lines=` | Raw terminal text. |
| GET | `/agents/:paneId/prompt` | `PanePrompt` for a blocked agent (poll while `parsing`). |
| POST | `/agents/:paneId/prompt` `{text}` | Types `text` into the agent and presses Enter. |
| POST | `/agents/:paneId/prompt/answer` `{optionIndex, expect}` or `{text, expect}` | Answers a blocked agent's prompt the ovis way: finds the options on screen, presses ↑/↓ to the chosen one, Enter (never types the option's number; many menus aren't numbered). `text` only when `prompt.freeText`. 409 when the prompt on screen is no longer `expect`. |
| POST | `/agents/:paneId/keys` `{keys[]}` | Raw keys (`pane.send_keys`, which works while blocked): Esc, interrupts. Use `/prompt/answer` for options. |
| POST | `/agents/:paneId/focus` | Focuses the pane in the herdr TUI ("Open in herdr"). |

## Workspaces and Projects

| Method | Path | Does |
|---|---|---|
| POST | `/workspaces/:id/workspace-agent` `{kind?}` | Starts the Workspace agent: a tab labelled `Workspace agent` with `claude` (default) or `opencode`, stamped `shephrd_level=workspace`. Returns `NewTabResult`. 409 when one exists. |
| POST | `/hooks/workspace-created` `{workspaceId, kind?}` | Called by the herdr plugin on `workspace.created`: starts the new Workspace's Workspace agent unless it's a linked worktree, has no folder, is home or `/`, already has one, or `SHEPHRD_AUTO_WORKSPACE_AGENT=0`. Returns `{started: true, tabId, paneId}` or `{started: false, reason}`. |
| POST | `/workspaces/:id/tabs` `{kind, prompt, images?}` | Starts a Project: a new tab with an agent, `prompt` as its first Message. Returns `NewTabResult`. |
| GET | `/workspaces/:id/feed?before=` | The Workspace's Group chat (`FeedPost[]`). |
| GET | `/workspaces/:id/logo` | Logo image, 404 without one. |
| POST | `/orchestrators/:id/message` `{text}` | Message to an Orchestrator's Lead agent. |
| GET | `/orchestrators/:id/plan` | `ProjectPlan`, 404 before the agent first reports. |
| GET | `/orchestrators/:id/workers` | `WorkerContent[]`: every Worker of the Project with its transcript. |
| POST | `/orchestrators/:id/close` `{force?}` | `CloseResult`. |

## Workspace agent (headless, one per Workspace)

| Method | Path | Does |
|---|---|---|
| GET | `/workspaces/:id/agent` | `{agent: WorkspaceAgentState, paneId: "agent:<id>", content: ChannelContent}`. |
| POST | `/workspaces/:id/agent/messages` `{text}` | Sends your message (starts the agent on first use). Live: SSE `workspace-agent` and `messages` for pane `agent:<id>`. |
| POST | `/workspaces/:id/agent/approval` `{approvalId, key}` | Answers `agent.approval`. 409 when no longer open. |
| POST | `/workspaces/:id/agent/interrupt` | Stops the current turn. |
| GET | `/workspaces/:id/requests?limit=` | Ledger: `RequestRecord[]` (request ↔ sessions ↔ PRs), newest first. |
| GET | `/recall?q=&workspaceId=&limit=` | Local memory search: `MemoryHit[]`. |
| GET | `/workspaces/:id/attention` | "Needs you": `AttentionItem[]`. Live: SSE `attention` `{workspaceId, items}`. |
| POST | `/attention/dismiss` `{id}` | Dismiss an item (it returns if the thing behind it changes). |
| POST | `/attention/merge` `{id}` | `gh pr merge --squash` the item's PR (you clicked Merge). |
| GET | `/prs?url=<pr url>&url=…` | PR status for the chat's PR cards and chips: `AttentionPr[]` (title, repo, state, `checks` + `checkCounts`, `mergeable`, `reviewDecision`, `head` → `base`, +/−, author, `updatedAt`). Answered from the same cached `gh pr view` (90 s) the Needs-you feed refreshes every minute, so it never polls GitHub on its own. Only `https://github.com/<owner>/<repo>/pull/<n>` URLs are read (max 20); unknown or unreadable PRs are left out. |
| POST | `/mcp/report` `{status, summary, needs?}` | Session-side: report to the Workspace agent (`X-Shephrd-Pane`). |
| POST | `/mcp/routines` `{title, prUrl? \| question?, everyMin?, hours?}` | Project agent's `add_routine`: a check on its own Project; when true the Workspace agent is pinged. `{id, everyMin, expiresAt}`. |
| GET | `/workspaces/:id/routines` | `Routine[]`, newest first (active and finished). |
| POST | `/hooks/claude` `{event, tool?, input?, output?, prompt?, message?}` | The shephrd Claude Code plugin's activity hook (`X-Shephrd-Pane`). `{ok, known}`. |
| GET | `/mcp/recall?q=` | Session-side: recall within the caller's Workspace. |

## Workspace agent playbook

How the Workspace agent works day to day, as markdown: a global playbook (`<dataDir>/playbook/global.md`, seeded with the
built-in default on first read) plus an optional per-Workspace override (`<dataDir>/playbook/workspaces/<id>.md`) layered
after it under `## This workspace (overrides the global playbook where they conflict)`. The agent sees the effective text
in its system prompt after the hard rules (which stay in code and can't be changed here); an edit while it runs reaches it
on its next turn. Every change is recorded in `<dataDir>/playbook/history.jsonl`. Wire types: `packages/shared/src/playbook.ts`.

| Method | Path | Does |
|---|---|---|
| GET | `/playbook?workspaceId=` | `PlaybookView`: `global`, this Workspace's `workspace` override (null when none), the `effective` text, `defaultText`, and `history` (newest first, max 50: global changes plus this Workspace's). Omit `workspaceId` for the global playbook alone. |
| PUT | `/playbook` `PlaybookEdit` | One edit: `{scope: 'global' \| 'workspace', workspaceId?, op, text?, section?, body?, rule?, reason, by?}`. Ops: `replace` (`text`), `set-section` (`section`, `body`; created at the end if missing), `append-rule` (`section`, `rule`; no duplicate), `remove-rule` (`section`, `rule`: exact text, case-insensitive, else a unique substring; exactly one bullet), `reset` (global → the default; workspace → override deleted). `reason` is required. Returns `PlaybookEditResult` `{view, change, removed?}`: `change` is null when nothing changed (nothing recorded); `removed` lists the bullets an agent's `set-section`/`replace` dropped. 400 on a bad body, an unsafe `workspaceId`, or a `remove-rule` with no or several matches (the error lists the section's rules); 404 for a missing section. SSE: `playbook` `{workspaceId}` (null for global). |
| POST | `/playbook/undo` `{changeId, workspaceId?}` | Reverts one change (restores its `before`; null deletes the file), records an `undo` change and sets the original's `undoneBy`. Returns `PlaybookEditResult` with the view for `workspaceId` (default: the change's own). 404 unknown change; 409 when already undone or the file changed since (undo the later changes first). SSE: `playbook`. |

## Calendar ("Today with agents")

| Method | Path | Does |
|---|---|---|
| GET | `/meetings?from=&to=` | `Meeting[]` overlapping the range (default: today, local time). Recurring meetings are expanded into occurrences whose `id` is `<id>@<startsAt>`. |
| POST | `/meetings` `NewMeetingRequest` | Books a slot; returns the `Meeting`. |
| PATCH | `/meetings/:id` `Partial<NewMeetingRequest> & {status?}` | Edits it. |
| DELETE | `/meetings/:id` | Cancels it. |
| POST | `/meetings/:id/start` | Starts it now: `run` sends its prompt, `alignment` starts an `Alignment` (returned). |

At `startsAt` the scheduler starts `run` and `review` meetings by itself. An `alignment` meeting turns `live` and
emits `meetings`; the app shows it as "Now" and offers to join (voice mode).

## Alignment interviews (voice mode)

| Method | Path | Does |
|---|---|---|
| POST | `/alignments` `{orchestratorId, topic, meetingId?}` | Asks the agent to interview you on `topic`, one question at a time. Returns the `Alignment` (status `live`, no questions yet; they arrive as `alignment` events). |
| GET | `/alignments/:id` | `Alignment`. |
| GET | `/alignments?orchestratorId=` | The latest Alignment per Orchestrator. |
| POST | `/alignments/:id/answer` `{questionId, answer}` | Records the answer and sends it to the agent. |
| POST | `/alignments/:id/pause` / `/resume` / `/end` | Mic muted, resumed, "End and save" (the agent writes the answers where `outcome` says). |

## Supervisor tools (used by the shephrd MCP server, `plugins/claude-code`)

Under `/mcp`. The caller names itself with header `X-Shephrd-Pane: <its herdr pane id>` (from `$HERDR_PANE_ID`);
the server derives its level and scope from the herdr snapshot. A Workspace agent can reach every Orchestrator and
Worker in its Workspace; a Project agent can reach its own Workers.

| Method | Path | Does |
|---|---|---|
| GET | `/mcp/hierarchy` | The caller's scope: Workspace → Projects → Workers, with status and plan summary. |
| GET | `/mcp/agents/:paneId?lines=` | Transcript (or terminal) of any agent in scope. |
| POST | `/mcp/message` `{orchestrator, text}` | Message to a Project agent (Workspace agent only). |
| POST | `/mcp/plan` `ProjectPlan` (minus ids) | The caller reports its Project's plan. |
| POST | `/mcp/alignment/question` `{alignmentId, text, options[], expected?}` | The caller asks its next alignment question. |
| POST | `/mcp/alignment/finish` `{alignmentId, outcome}` | The caller closes the interview. |
| POST | `/mcp/meetings` `NewMeetingRequest` | The caller books time with you. |
| GET | `/mcp/playbook?scope=` | `read_playbook`: the playbook as the caller's Workspace agent sees it (any level may read): `{scope, effective, global, workspace, recentChanges}`, `recentChanges` = the last 10 changes `{id, at (ISO), op, scope, section, rule, reason, by, undone}`. `scope=global` returns the global text alone. |
| POST | `/mcp/playbook` `{op, scope?, section?, body?, rule?, changeId?, reason?}` | `update_playbook` (Workspace agent only; 403 otherwise): `op` is `set-section`, `append-rule`, `remove-rule` or `undo` (`changeId`; only a change visible to this Workspace). `replace`/`reset` → 400 (the user's, in the app). `scope` defaults to `global`; `workspace` = the caller's Workspace. `reason` (the user's words) is required except for undo. Recorded with `by: 'agent'` through the same store as `PUT /playbook` (history, undo, SSE `playbook`). Returns `{changeId, op, scope, section, rule, removed[], note}`: `changeId` null when nothing changed; `removed` = the bullets that disappeared. Playbook errors keep their status (400/404/409). |

## Transcripts

`ChatMessage.tools[]` carry `id`, `state` (`pending` → `ok`/`error` once the result is read) and `detail` (`ToolDetail`:
shell command + trimmed output, edit before/after, write, read, search, todos, agent, web, mcp), built in
`server/src/transcripts/tool-detail.ts` for both Claude Code and OpenCode. A `messages` event re-sends any message whose
calls changed state.

## Deep links

The Mac app handles `shephrd://workspace/<id>`, `shephrd://orchestrator/<tabId>`, `shephrd://agent/<paneId>`,
`shephrd://alignment/<id>` and `shephrd://meeting/<id>`. The herdr plugin's "open" action uses `shephrd://orchestrator/<focused tab>`.

## Closed Projects and Sessions (closing is reversible)

Closing never asks and never loses work. Before anything is closed, `closeSession` records it: name, folder, branch, the agent's own session id, request and PRs. A worktree is removed only when everything in it is on the remote; otherwise it stays on disk. A Project or Session closes automatically once it has been idle for 60 s, nothing is running, it has at least one PR, none is open, and every merged one went into the default branch. A reopened tab is never auto-closed again. Each Workspace in `/state` carries `closedSessions` (newest first, max 25).

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/workspaces/:id/closed-sessions?limit=` | | `ClosedSession[]` |
| POST | `/api/closed-sessions/:id/reopen` | | `{ ok, tabId, paneId, resumed }`. Opens a new tab in the same folder, re-adding the worktree from its branch if needed, and runs `claude --resume <id>` / `opencode --session <id>`. |

The Workspace agent's tools are `close_session` (no approval) and `reopen_session`. Its context lists "Recently closed".

### The tab close button (× and ⌘W in the app)

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/sessions/:id/close-preview?summary=1` | | `ClosePreview`: `{ active, reasons, facts: {branch, uncommitted, unpushed, workers, plan, working, waiting, gitRead}, lossy, summary, summaryStatus }`. `:id` is the tab (Orchestrator) id. |
| POST | `/api/sessions/:id/close` | `{ discard?, confirmed? }` | `CloseSessionResult`: `{ closed, reason, closedId, removedWorktree, stoppedWorkers, preview }`. |

A tab is **active** when its lead is working, it or a Worker waits on you, `stillRunning` (a fleet-run tag, live Workers,
a plan planning/running), or its own worktree has uncommitted or unpushed work. That last case is **lossy**. Git facts
come from the same `unsavedFacts` that `close_session` decides with, and only for a Session in its own worktree.
With no upstream, the branch's own commits (on no remote and no other branch) count as unpushed. The facts never come
from a model. Without `summary` the preview answers at once. With `summary=1` an active tab also gets 2–4 plain lines
from one tool-less Haiku turn over the Session's state, plan, hook activity and recent conversation
(`summaryStatus: ready`). If the model is still running after 3 s the reply is `timeout`, and on an error it is
`failed`; both carry the facts only. The run continues and is cached for 10 min by the Session's fingerprint, and a
facts-only call on an active tab starts it early. An idle tab never asks the model.

The close is `close_session`'s path: it is recorded, can be reopened from "Closed", and the worktree is removed when
clean. It also stops the agent (it doesn't refuse mid-turn) and closes its Workers' panes. Without `confirmed`, an
active tab is not closed: `closed: false` comes back with a fresh `preview`. Lossy work needs `discard`, which
force-removes the worktree; commits stay on the local branch. The pinned Workspace agent tab answers 400.

### Ship it or drop it (Workspace agent mode)

Work is never parked. `close_session` refuses when a worktree has uncommitted or unpushed work. The Workspace agent then either gets the work committed, pushed and PR'd, or closes the session with `discard: true` (force-removes the worktree; committed work stays on its local branch). `merge_pr` squash-merges on the remote, and only when the PR is open, not a draft, mergeable, and its checks are green or absent. Every 5 minutes, and 30 s after start, `Attention.sweep()` sends each Workspace agent one `[sweep]` report. It lists Projects that have been quiet for 10 min or more and are stuck short of done: a draft PR, failing checks, conflicts, a green PR ready to merge, uncommitted or unpushed work with no PR, or idle for over an hour with nothing to ship. The same fact is repeated at most every 2 h.
