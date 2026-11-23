# Shephrd HTTP API

The server (`server/`) listens on `http://127.0.0.1:4848` (override with `SHEPHRD_PORT`). Every route is under
`/api`. Every write (anything that isn't GET/HEAD) must send the header `X-Shephrd: 1`. Requests whose `Host` isn't
loopback are refused. Wire types live in `packages/shared/src` (`index.ts`, `shephrd.ts`). Every timestamp is ms epoch.

## Live state

| Method | Path | Returns |
|---|---|---|
| GET | `/state` | `FleetState`. `workspaces[]` → `orchestrators[]`; each Orchestrator has `level` (`workspace` / `project`), `plan`, `agents[]` (lead first), `spawned[]` (Workers). `Workspace.workspaceAgentId` points at the Workspace agent's Orchestrator. |
| GET | `/audit` | Coverage: `{ok, herdr, shown, missing[{paneId, reason}], notes[], transcripts{paneId: ok\|pending\|missing\|terminal}}`; every herdr agent placed or explained. |
| GET | `/events` | Server-Sent Events, one JSON `ServerEvent` per `data:` line. First event is `state`. Types used by the Mac app: `state`, `messages`, `feed`, `plan`, `meetings`, `alignment`. |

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
| POST | `/mcp/report` `{status, summary, needs?}` | Session-side: report to the Workspace agent (`X-Shephrd-Pane`). |
| POST | `/mcp/routines` `{title, prUrl? \| question?, everyMin?, hours?}` | Project agent's `add_routine`: a check on its own Project; when true the Workspace agent is pinged. `{id, everyMin, expiresAt}`. |
| GET | `/workspaces/:id/routines` | `Routine[]`, newest first (active and finished). |
| POST | `/hooks/claude` `{event, tool?, input?, output?, prompt?, message?}` | The shephrd Claude Code plugin's activity hook (`X-Shephrd-Pane`). `{ok, known}`. |
| GET | `/mcp/recall?q=` | Session-side: recall within the caller's Workspace. |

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

## Transcripts

`ChatMessage.tools[]` carry `id`, `state` (`pending` → `ok`/`error` once the result is read) and `detail` (`ToolDetail`:
shell command + trimmed output, edit before/after, write, read, search, todos, agent, web, mcp), built in
`server/src/transcripts/tool-detail.ts` for both Claude Code and OpenCode. A `messages` event re-sends any message whose
calls changed state.

### Rich UI (`ChatMessage.rich`)

An agent can put native UI in a message with a fenced ```` ```ui ```` block (info string exactly `ui`) whose body is JSON:
one `UiNode` or an array of them, from the fixed catalog in `packages/shared/src/rich-ui.ts` (`Table`, `BeforeAfter`,
`KeyValue`, `Stat`, `StatusList` (alias `Checklist`), `Callout`, `Card`, `Row`, `Code`, `Markdown`, `PRRef`,
`SessionRef`). The server parses and validates it (`server/src/rich-ui/`) and sets `rich?: RichSegment[]`, the message
text split in order. `text` keeps the original full text. `rich` is absent when the text has nothing rich; clients render
`rich` when present, else `text`.

`rich` also appears without any ```` ```ui ```` block: the server auto-upgrades GFM pipe tables in assistant markdown to
`Table` nodes, and a `Before` table followed by an `After` table to one `BeforeAfter`, as `ui` segments with
`source: 'auto'` (see `docs/rich-ui.md`). Only `assistant` messages carry `rich`. It is recomputed whenever a message's
text changes and re-sent with the message in `messages` events; the same text always gives the same `rich`.

| `kind` | Fields | Meaning |
|---|---|---|
| `markdown` | `text` | Plain text between blocks. |
| `ui` | `nodes`, `source` | A validated block. `source` is `block` (a ```` ```ui ```` block) or `auto` (upgraded from markdown by the server). |
| `invalid` | `text`, `error` | A ```` ```ui ```` block whose JSON did not parse, whose root is not a node or an array of nodes, or that broke a limit. Render `text` as a code block plus a faint `error` note. |
| `pending` | `text` | An unterminated ```` ```ui ```` block at the end of a message that is still arriving. |

Inside a valid block, a node with an unknown `type` or unusable props becomes a `Markdown` node (its `text` or `title`,
else a fenced JSON dump), and the rest of the block still renders. Limits: depth ≤ 6, ≤ 200 nodes per block (more fails
the block), ≤ 500 rows and ≤ 30 columns per table (cut, with a note), strings ≤ 4000 characters, block JSON ≤ 64 KB.
`BeforeAfter` rows arrive with `mark` / `changed` already filled by the server.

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

### Ship it or drop it (Workspace agent mode)

Work is never parked. `close_session` refuses when a worktree has uncommitted or unpushed work. The Workspace agent then either gets the work committed, pushed and PR'd, or closes the session with `discard: true` (force-removes the worktree; committed work stays on its local branch). `merge_pr` squash-merges on the remote, and only when the PR is open, not a draft, mergeable, and its checks are green or absent. Every 5 minutes, and 30 s after start, `Attention.sweep()` sends each Workspace agent one `[sweep]` report. It lists Projects that have been quiet for 10 min or more and are stuck short of done: a draft PR, failing checks, conflicts, a green PR ready to merge, uncommitted or unpushed work with no PR, or idle for over an hour with nothing to ship. The same fact is repeated at most every 2 h.
