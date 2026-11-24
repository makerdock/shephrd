# STRUCTURE: server

Express 5 server behind the Shephrd Mac app (forked from Fleet HQ's `apps/server`, so its sections below still describe the
fleet engine, PA and Status checks). Port 4848, data in `~/.shephrd`. It watches herdr and turns its agents into chat channels. Runs as plain
TypeScript on Node 24's built-in type stripping, so there is no build step. Only
erasable syntax is allowed: no `enum`, no constructor parameter properties, and imports end in `.ts`.

## Data flow

```
herdr socket ──events.subscribe──▶ HerdrWatcher ──debounced──▶ Fleet.refresh()
                                                                 │ session.snapshot
                                                                 ▼
                                               buildWorkspaces() → FleetState
                                                                 │ diff vs previous
                                                                 ▼
                                   feed posts (SQLite) + SSE `state` / `feed` events
~/.claude/projects/*/<session>.jsonl ──poll 1.5s──▶ TranscriptTracker ──▶ SSE `messages`
POST /pa/messages ──▶ Pa (queue) ──spawn──▶ acpx <agent> prompt -s fleet-hq-pa-<agent> --format json
                                              │ JSON-RPC lines, parsed as they arrive
                                              ▼
                                SSE `pa-message` / `pa-delta` / `pa-status`
                                              │ tool_call (execute) ──▶ `pa-command` Group chat post
   acpx --mcp-config ──stdio──▶ pa/mcp.ts ──HTTP (X-Fleet-HQ: 1)──▶ /api/pa/tools ──▶ herdr / Fleet.post
GET /agents/:id/prompt ──▶ PromptParser ──acpx (tool-less, Haiku)──▶ PanePrompt JSON, cached per screen
app start (first snapshot, POST /workspaces/refresh) / new Workspace root ──▶ WorkspaceProfiler (queue, one root at a time)
   ──▶ syncRepo: git fetch, fast-forward when safe ──▶ HEAD ≠ profile's sha? ──acpx exec, read-only tools, in the repo──▶ name / description
                                        └── git remote ──▶ GitHub repo         profiles.json ──▶ Workspace.profile ──▶ SSE `state`
every snapshot ──▶ LogoFetcher.observe (new Workspace, or none yet: the backfill; POST /workspaces/:id/logo/refetch forces it)
   ──acpx exec, read-only, cwd = that Workspace's root──▶ candidate paths ─┐
   scanLogos(root): app icons › logo files › favicons › README › manifests ─┴▶ rankLogos ──▶ copy + sips 256 px PNG
   (nothing in the repo → the GitHub org avatar via gh → else `none`: clients draw a monogram)
   ──▶ <dataDir>/logos/<workspaceId>.<ext> + <id>-256.png, SQLite workspace_logos ──▶ Workspace.logo ──▶ SSE `state`
every 5 min ──▶ StatusChecks.pass() ──per Orchestrator──▶ digest ──▶ Laya (ONNX, in-process) ──▶ facts overrule
                                                            │ checks.jsonl                         ▼
                                                            └────────────── Orchestrator.verdict ──▶ SSE `state`
```

## Shephrd additions

```
herdr snapshot ──buildWorkspaces──▶ Orchestrator.level (workspace | project) + Workspace.workspaceAgentId
                       └── store/plans (SQLite) ──▶ Orchestrator.plan
shephrd MCP (plugins/claude-code/mcp) ──X-Shephrd-Pane──▶ /api/mcp/* ──hierarchy/scope──▶ read_agent · message_project
                                                                          · start_project · report_plan · alignment · book_meeting
calendar/scheduler (30 s) ──due meeting──▶ run: promptAgent(prompt) · review: REVIEW_PROMPT · alignment: live → join
Mac app POST /alignments ──▶ alignment/interview ──promptAgent(protocol)──▶ agent ──ask_alignment_question──▶ SSE `alignment`
herdr plugin (plugins/herdr) ──POST /api/hooks/herdr──▶ Fleet.refreshNow()
```

| File | Purpose |
|---|---|
| `src/store/db.ts` | The one `node:sqlite` handle (`<dataDir>/shephrd.db`, WAL, `busy_timeout` 5 s so parallel `node --test` files wait for the lock), shared by every store. Transcripts are never copied in. Every string bound to a statement's `run` passes through `redactStored` first, so no store can persist a secret. |
| `src/redact.ts` | Secret redaction, the one function for every path that turns tool calls or messages into text. `redact(text)`: Anthropic keys and Claude OAuth tokens, OpenAI, GitHub (`gh[pousr]_`, `github_pat_`), AWS key ids, Slack, Stripe, Google, npm, `Bearer …`, `Authorization:`/`X-Api-Key:` headers, `--token`/`--password` flags, `*_TOKEN=`/`*_KEY=`/`*_SECRET=`/`PASSWORD=` assignments, PEM private keys, URL userinfo. Typed tokens keep a short prefix (`sk-ant-oat01-…[redacted]`); named values keep the name. Idempotent, never consumes `"` or `\`. `redactDeep(value)` (same reference when clean), `redactStored(text)` (JSON value by value), `countSecrets(text)`. Ingestion: `store/db.ts`, `Activity.record`, report `note()`, `remember()`. Render: `http/redact-out.ts`, the Workspace agent's per-turn context, tool results and `[report]`s, `describeFacts`, the PA's MCP results. Tests: `redact.test.ts`. |
| `src/store/purge-secrets.ts` | One-off purge of secrets stored before `redact.ts`: every text column of every table (FTS5 through the table, never its shadow tables) and the data dir's `*.jsonl`/`*.log` (not `worktrees/`, `app-backup/`, `logos/`, `lan/`), redacted in place, counts only. `runPurgeOnce` runs at server start once per database (`shephrd_migrations`). |
| `src/http/redact-out.ts` | `sseFrame(ev)` and the `redactJsonBodies` middleware: `apiRouter` redacts every SSE frame and JSON body again, which also covers paired phones (the LAN listener mounts the same router). |
| `scripts/purge-secrets.ts` | `npm run purge:secrets -w @shephrd/server`: runs the purge now and lists Claude Code transcripts (`~/.claude/projects/**/*.jsonl`) that hold secret-shaped strings, path and count only. Those files are Claude Code's: never modified. |
| `src/store/plans.ts` | `ProjectPlan` per Orchestrator. `readPlan()` validates an agent's `report_plan` body leniently (unknown statuses fall back; omitted lists keep the last value). `stampCompletion()` gives todos, waves and the plan a `completedAt` the first report that marks them done and keeps it on repeats. `planProgress()`. |
| `src/store/list-items.ts` | Each Project/Session as a todo-list item (`list_items`, by tab id): `markCompleted` (first time wins), `reopenItem`, `archiveItem`, `unarchiveItem`, `itemTimes`. Pure rules: `itemProgress` (children: plan todos, else live Workers), `isProjectDone`, `syncProjectItem` (run on every fleet refresh; sets `Orchestrator.completedAt/archivedAt/progress`), `closedItem` (closing counts as done). Tests: `list-items.test.ts` (`npm test`, node:test on a temp `SHEPHRD_DATA_DIR`). |
| `src/store/meetings.ts` | Calendar. `readMeeting()` validates bookings; `listMeetings(from, to)` expands `recurrence` (`FREQ=DAILY`, `FREQ=WEEKLY;BYDAY=…`) into occurrences `<id>@<startsAt>`; per-occurrence status lives in `meeting_overrides`. `dayRange()`. |
| `src/store/alignments.ts` | Alignment interviews, whole object as JSON. `newAlignment`, `addQuestion`, `answerQuestion`, `latestAlignment`. |
| `src/transcripts/opencode.ts` | `OpencodeTracker`: reads OpenCode's own SQLite read-only, both layouts (legacy `session/message/part`, v2 `session_v2/session_message/session_part`). Session by herdr's `agent_session` id, else the newest session in the pane's cwd. Same `refresh()`/`messages` shape as the Claude tracker. `toChat` attaches `rich` via `withRich`, with `streaming` while an assistant message has no `data.time.completed` (OpenCode rewrites parts in place as they stream). |
| `src/hierarchy/scope.ts` | `resolveCaller()` (pane → level, Workspace, Orchestrator, all from the snapshot), `canRead`, `findInScope`, `describeScope`. Workspace agent: whole Workspace. Project agent: itself and its Workers. Worker: itself. |
| `src/hierarchy/workspace-agent.ts` | `startWorkspaceAgent()`: tab `Workspace agent`, `stampPane(shephrd_level=workspace)`, start the harness, send `workspaceAgentBrief()`. |
| `src/hierarchy/auto-start.ts` | `autoStartWorkspaceAgent(fleet, workspaceId)`: a new herdr workspace gets its Workspace agent (herdr plugin hook `workspace.created` → `POST /api/hooks/workspace-created`). Waits for herdr to fill the workspace in (`Fleet.sync()`, up to 4 × 2.5 s), then skips — with the reason returned — linked worktrees (herdr's flag **and** `isLinkedWorktree()`: git `--git-dir` ≠ `--git-common-dir`, since the flag can lag the event), no root, home or `/`, an existing Workspace agent, or a start already in flight. `SHEPHRD_AUTO_WORKSPACE_AGENT=0` turns it off. Verified live: a primary repo got its agent; its worktree was skipped. |
| `src/hierarchy/projects.ts` | `startProject()`: the one way a Project tab is started (app route and `start_project` tool). |
| `src/alignment/interview.ts` | `Interviews`: `start` (prompts `protocolPrompt`), `ask`/`finish` (from the agent, checked against its pane), `answer` (stored, then typed into the agent), `pause`/`resume`/`end`. Emits `alignment`. |
| `src/calendar/scheduler.ts` | `Scheduler`: 30 s tick over today's occurrences. Starts `run`/`review` meetings (10 min grace), turns `alignment` ones `live` and `missed` after their end, posts a Group chat note when the agent is gone. `startNow()` for the app's Join/Start. Emits `meetings`. |
| `src/http/shephrd-routes.ts` | App routes: Workspace agent, plans, Workers, meetings, alignments, `/hooks/herdr` (docs/API.md). |
| `src/audit.ts` | `audit(snapshot, state, transcriptOf)`: walks herdr's raw snapshot and checks that every agent is placed (member or Worker); otherwise it reports `missing` with a reason (`not-in-model`, `workspace-missing` fail the audit; `parent-gone`, `unattributed-worktree` are the fleet's state). Notes list Claude/OpenCode agents without a readable transcript. `GET /api/audit`; polled by the app and `scripts/watch-coverage.mjs`. |
| `src/prompts/answer.ts` | `answerPrompt()` + `locateOptions()`: answer a blocked prompt ovis-style — re-read the parsed prompt, check it is still the one the app showed (`expect`, else `PromptChanged` → 409), find each option's line on screen (bottom-up, in order), press ↑/↓ from the `❯` cursor then Enter. Falls back to the option's digit only when labels aren't on screen. Free text via `pane.send_text` + Enter. |
| `src/transcripts/ack.ts` | `ChatMessage.ack` for the Workspace agent's chat (docs/API.md "Message acks"). Pure: `deriveAcks(messages, sources)` / `withAcks` (copies) / `ackFor(window, closed, sources)` / `isOwnMessage`. `AckSources`: the agent's live `status`/`error`, the tracker's `sessionTargets` and `apiErrors`, and a `label(ref)` that looks only in the caller's Workspace. `workspace-agent/routes.ts` applies it to `GET /workspaces/:id/agent` and to the 1.5 s `messages` poll, which re-sends a message whenever its ack changes. Tests: `ack.test.ts` (with a fixture of the absorbed-message transcript). |
| `src/transcripts/tool-detail.ts` | `toolDetail(name, input)`: a `ToolDetail` per tool for Claude Code and OpenCode names (shell, edit/multiedit, write, read, grep/glob, todowrite, task/agent, web, mcp__*). `resultText`, `trimOutput` (last 40 lines, 3000 chars). The Claude tracker pairs `tool_result`s back to calls by id (`results()`), setting `state` and shell output. |
| `src/http/mcp-routes.ts` | Supervisor routes under `/api/mcp`, scoped by `X-Shephrd-Pane`. `GET/POST /mcp/playbook` wrap `playbook/agent-tools.ts` (write: Workspace agent only). |

`herdr/client.ts`: `sendKeys` uses `pane.send_keys` (herdr's `agent.send_keys` refuses blocked agents, which is when keys are needed); `sendText`; `startAgent` returns as soon as the agent is up even if blocked; `deliverWhenReady(paneId, text)` sends a new agent's first Message in the background once it is idle (a fresh Claude Code blocks on folder trust first, and a prompt sent then is lost). `Fleet` gained `trackerFor` for OpenCode, `content()` for Worker panes, `herdrAgent()`, `orchestratorOf()` (follows a Worker's
Parent stamp), `workspaceOf()`, `refreshNow()` and `publishStateSoon()`. `/agents/:paneId/prompt` (POST) accepts Worker panes,
so the app can talk to the Worker behind a todo. `herdr/model.ts` has `isWorkspaceAgent()`, `LEVEL_TOKEN` and
`WORKSPACE_AGENT_LABEL`, and `herdr/client.ts` has `stampPane()` (`pane.report_metadata`; tokens from different sources merge,
verified on herdr 0.9.5).

## Workspace agent (workspace-agent/)

The Workspace agent is a **headless Claude Code session per Workspace**, run by this server through the Claude Agent SDK
(`@anthropic-ai/claude-agent-sdk`). It is the one agent you talk to: it routes each request to a Session (or spawns one),
refines it into a prompt, tracks reports, and closes Sessions when done. Decided in docs/adr/0005.

```
app POST /workspaces/:id/agent/messages ──▶ WorkspaceAgent.send (priority next) ──▶ query() streaming input
     UserPromptSubmit hook ──▶ <shephrd-context>: live Sessions (+ still-running reason, live activity), open requests,
                               active routines, reminders, recall hits
     pasted image paths ──▶ image blocks on the message (tabs/new-tab.ts imageBlocks), so the agent sees screenshots
     PreToolUse hook (guard) ──▶ no Edit/Write ever · Bash runs without asking (YOLO), destructive commands refused
     MCP shephrd (in-process) ──▶ list_sessions · spawn_session · send_to_session · read_session · close_session
                                   · recall · update_request · book_meeting · add_routine · list_routines · cancel_routine
                                   · add_reminder · list_reminders · cancel_reminder · snooze_reminder (reminder-tools.ts;
                                     the same four as /api/mcp/reminders* for a Workspace agent in a Claude Code tab)
spawn_session {kind: feature|bug} ──▶ git worktree add -b feat|fix/<slug> <dataDir>/worktrees/… (no commits: primary
     checkout) ──▶ herdr tab.create in the Workspace ──stamp shephrd_parent/request/branch/kind──▶ start Claude
     ──▶ accept the trust prompt for that exact worktree path ──▶ deliverWhenReady(KIND_BRIEF + prompt + footer)
Claude Code hooks (plugin activity.mjs) ──▶ POST /hooks/claude ──▶ activity.ts: refreshNow + rolling log + notable facts
routines.ts (30 s tick) ──▶ gh pr view | one Haiku true/false ──true──▶ WorkspaceAgent.report
     └─ same tick ──▶ reminders.ts ReminderScheduler.tick ──due──▶ fire() (saved first) ──▶ WorkspaceAgent.report(text,
        'reminder') + ledger · built-in `health` ──▶ setBuiltinHandler fn (none: silent) ──▶ fleet.publishStateSoon
        built-in `health` (every 2h) ──▶ health.ts runHealthCheck: per Session gatherFacts (attention.shipFacts, activity,
        lastMessage) ──▶ fingerprint unchanged? reuse : one Haiku classification (fallback heuristic) ──▶ decide()
        ──changes only──▶ `[reminder] Session health check: …` · summary ──▶ lastResult
Fleet 'agent-status' / 'pr-opened' ──▶ reports.ts ──▶ WorkspaceAgent.report (priority later, 20 s debounce) + memory + ledger
Fleet changes ──▶ attention.ts (1 s debounce, 60 s PR refresh) ──▶ SSE `attention` {workspaceId, items}
```

| File | Purpose |
|---|---|
| `workspace-agent/attention.ts` (ship mode) | `mergePr(ref, cwd)`: green-only squash merge on the remote, backing the agent's `merge_pr`; refuses (before any `gh` call) a PR outside the Workspace's repo, every PR when that repo is unknown, and any call without a `cwd`. `prUrls(o)` (ledger, plan, transcript) keeps only PRs in the Workspace's repo, so "Needs you", auto-close and the health check never see another repo's PR; `merge()` (the app's Merge button) applies the same check. `shipFacts(o)`: a Project's linked PRs, its worktree's unsaved work and the blocked prompt's question, for the Session health check (`health.ts`, which replaced the old 5-minute `[sweep]`). `sessions.ts` `unsaved()` is exported for it; `closeSession({discard})` refuses unsaved work unless discarding. |
| `workspace-agent/archive.ts` | Closed Projects/Sessions (`closed_sessions` table): `recordClosed`, `listClosed`, `getClosed`, `setWorktreeKept`, `wasReopened`, `reopenSession` (new tab, same folder, worktree re-added from branch, agent resumed with `--resume`/`--session`). `listClosed` returns list items: every closed one still in the list, then the newest archived ones, each with its times, last plan and progress; on the first run with `list_items`, earlier closed ones are archived. `sessions.ts` `closeSession` records first, keeps worktrees with unsaved work, never asks; `attention.ts` `autoClose` closes Projects whose PRs all merged to the default branch. |
| `workspace-agent/agent.ts` | `WorkspaceAgent` (one per Workspace, started on first message or by auto-start) and `WorkspaceAgents`. Options: `cwd` = the Workspace root, `resume` the saved session, `systemPrompt` = the `claude_code` preset + `buildSystemPrompt(ws, effectivePlaybook)` (built-in `role()` with the hard rules, then the user playbook; see playbook/), `settingSources: ['user','project']` (your skills, plugins, CLAUDE.md), `disallowedTools` = edits, `canUseTool`, hooks. `guard()` (decision in the pure `guardDecision()`) is a PreToolUse hook so your own permission settings (bypass/auto mode) can't skip the limits; YOLO mode: Bash runs without an approval card; only `DESTRUCTIVE_COMMAND` (force push, push to main, local merge/rebase/reset --hard, branch -D, worktree remove, `gh pr merge`, `rm -rf`) is refused with a reason. `isReadOnlyCommand()` still short-circuits inspection commands. `ask()` parks an approval (`state.approval`) until `answer()`; it is now only used by `close_session` when work could be lost. Auth is the local Claude Code's: your subscription login by default, `ANTHROPIC_API_KEY` when set. `role()` has a short "Rich UI in chat" section (when to emit a ```` ```ui ```` block, the catalog's type names) that points at the shephrd-workspace skill for the full props; keep the two in step. |
| `workspace-agent/sessions.ts` | `spawnSession({kind})`: a Session is a **new tab in the Workspace's own herdr workspace** (`createTab`) running Claude Code in a git worktree at `<dataDir>/worktrees/<workspace>/<branch>` on `feat/<slug>-<tag>` or `fix/<slug>-<tag>` (from origin's default branch). A repo with no commits has nothing to branch from, so the tab runs in the primary checkout with `NO_COMMITS_FOOTER` (don't commit) and `worktree: false`. Stamps `shephrd_parent` (= the Workspace itself) / `shephrd_request` / `shephrd_branch` / `shephrd_kind`, `startWhenShellReady` (herdr refuses `agent.start` until the new shell is up), `acceptOwnWorktreeTrust`, `deliverWhenReady(KIND_BRIEF[kind] + prompt + footer)`; on failure the tab, worktree and new branch go and its request is cancelled. `sendToSession`, `closeSession` (Close check; `warn` findings return `{closed:false, check}`; a tab Session's tab closes and its worktree is removed — never the primary checkout, and the branch stays; an older worktree-workspace Session is removed with `worktree.remove`; a plain Project tab is closed), `readAgentText`, `REPORTING_FOOTER`, `KIND_BRIEF`.. **Tab close button:** `unsaved()` / `unsavedFacts()` (uncommitted files, and commits not on the upstream or, with none, on no remote or other branch), `closeTarget()` (lead, checkout, own-worktree check, shared with `closeSession`), `closeSession({stop})` (stop: don't refuse mid-turn), `sessionContext()` (the model's view of a Session, also used by routines), `closePreview()` (facts via `tabs/close-preview.ts`, summary via `askHaiku`, cached 10 min by fingerprint, started early by a facts-only call) and `closeFromApp()` (refuses an active tab unless `confirmed`, then `closeSession({stop: true})` and `closePane` for each Worker). |
| `workspace-agent/ledger.ts` | SQLite: `requests` (request ↔ sessions ↔ PRs), `workspace_agents` (session id per Workspace), and the `memory` FTS5 table (porter tokenizer). `recall()` = BM25 with a mild recency damping; `remember()`; `linkPr()`; `memoriesOf(kind, ref, workspaceId, since)` (exact column filters, no FTS: a Project's own reports, for the standups). |
| `workspace-agent/reports.ts` | `wireReports` (returns its `Note` for other modules): a Project/Session lead going working→idle (with its last reply) or →blocked, and PRs opened, become `[report]` messages to the Workspace agent and memory entries. A turn end is never reported as "finished": it says "ended a turn but is NOT done: <stillRunning>", "…with a question for the user", or "not necessarily done". Scoped: a fact whose ref is another Workspace's herdr id (`wX:…`) is dropped, and a PR outside the Workspace's repo is neither linked nor reported. |
| `workspace-agent/activity.ts` | `Activity`: live activity from the shephrd plugin's Claude Code hooks (`POST /hooks/claude`). Every hook calls `fleet.refreshNow()`; each Project keeps a 40-line log (`recent()`, shown in the Workspace agent's context and `list_sessions`); commits, pushes, failing test runs and Notification waits become report facts at once. A test run fails only by `testFailure(output, exitCode?)` (pure, exported): a runner summary with failures > 0 (node:test, swift, jest/vitest, pytest, mocha, cargo, go) or a nonzero exit code; `fail 0` or the bare word never counts (Claude Code's PostToolUse sends no exit code today). `failedTests(id, sinceMs)` counts them for the health check. |
| `workspace-agent/health.ts` | The Session health check, run by the built-in `health` reminder (`setBuiltinHandler` in `routes.ts`). `gatherFacts` per active Project (status, needs-you + prompt, `stillRunning`, plan, Workers, activity since the last check with commits/pushes/test runs/`failedTests`, PRs and unsaved work via `Attention.shipFacts`, quiet time, the last reply's tail, lead pane alive); `fingerprint` (unchanged → stored classification reused, no model call); `classifyWithHaiku` (one tool-less Haiku turn → `{state: moving|stuck|waiting|done, reason, question, sameAsBefore, action}`, `readClassification`; the SDK is imported lazily) with `heuristic` fallback (the old sweep's rules; a missing lead pane is always stuck); pure `decide(prev, next, now)` (report changes only; same blocker re-surfaced once per 24 h); SQLite `session_health`; `runHealthCheck(workspaceId, {collect, classify})` → `{message, summary}`. Scoped (`scope.ts`): `FactSources.repos` drops PRs outside the Workspace's repo and `redactForeignPrs` blanks their links in the reply and activity; facts of another Workspace's Session are dropped; `scopeAction` turns any `merge_pr` action naming a PR that isn't one of the Session's own open PRs into `read_session`. Tests: `health.test.ts`, `scope.test.ts`. |
| `workspace-agent/routines.ts` | `Routines`: yes/no checks an orchestrator registers while it waits (`add_routine` for the Workspace agent, `/mcp/routines` for Project agents), in SQLite `routines`. A 30 s tick runs due ones: `pr-merged` via `prInfo` (no model; closed-unmerged also ends it), `question` via one tool-less Haiku turn over the Session's state, plan, activity and recent conversation that must reply `{"answer": bool, "why"}` (`readVerdict`), skipped while the Session's fingerprint is unchanged. True → `[report]` to the Workspace agent to look again; expiry (default 24 h) is reported too. The context comes from `sessions.ts` `sessionContext` and the model turn from `cheap-model.ts` `askHaiku`. The same tick also runs `ReminderScheduler.tick()` first (own guard, not awaited, so a slow model check never holds a reminder back): one timer for both. |
| `workspace-agent/schedule.ts` | Pure reminder schedule parsing (takes `now` and an IANA `tz`; no clock, no I/O): `parseSchedule(when)` → `ReminderSchedule` (`once` from a duration "3d"/"in 2h30m", a moment "tomorrow 9am"/"friday 10:30"/"2026-12-01 09:00"/ISO; `every` from "every 6h"; `cron` from five fields or words "every weekday at 10am" → `0 10 * * 1-5`), throws `ScheduleError` (unreadable, past, bad cron, unknown tz). `nextRun`, `nextCron` (DST-safe), `minGap` (for the floor), `describeSchedule`, `formatAt`, `parseDuration`, `localTimezone`. Tests: `schedule.test.ts`. |
| `workspace-agent/reminders.ts` | Reminders, SQLite `reminders (id, workspace_id, status, next_at, json)`. `addReminder` (→ `{reminder, deduped}`: dedupe on Workspace + target + normalized task + `when`; cap 10 active recurring non-built-in per Workspace; floor 15 min, `SHEPHRD_REMINDER_MIN_EVERY_MS`), `listReminders`, `getReminder`, `cancelReminder` (built-in → paused), `snoozeReminder`, `updateReminder` (`enabled` for the built-in only, `when`), `scheduledItems` (for `fleet.scheduled`; active routines from `routines.ts` too), `ensureBuiltins` (one `health` "Session health check" `every 2h` per Workspace, never recreated), pure `fire(r, now)` (one-off → done; recurring → next from now, so missed runs collapse), `setBuiltinHandler('health', fn)` (fn returns a message, null = silent, or `{message, summary}` for `lastResult`), and `ReminderScheduler` (`tick(now)`, injected `deliver`; no `Fleet` import, so tests drive it directly). `ReminderError` + `ScheduleError` = 400 (`isBadRequest`). Tests: `reminders.test.ts`. |
| `workspace-agent/reminder-tools.ts` | The Workspace agent's reminder tools over `reminders.ts`, shared by the in-process MCP (`agent.ts` `tools()`) and the plugin routes `/mcp/reminders*` (`routes.ts`, Workspace-agent level only, another Workspace's id → 404): `addReminderFromTool` (resolves `session` by tab id / Lead pane / branch / request id / name via `findSessionRef`, then `addReminder`; parsing, dedupe and caps stay in `reminders.ts`), `listForTool`, `cancelForTool` / `snoozeForTool` (scoped to one Workspace), `compactReminder` (id, schedule, `nextAt` as ISO, `deduped`), and `WHEN_HELP` (the `when` description, mirrored in the plugin's schema). Tests: `reminder-tools.test.ts` (own data subfolder: parallel test processes race on a new db's WAL pragma). |
| `workspace-agent/scope.ts` | Workspace scoping. `workspaceRepos(root)` (the `origin` remote's `owner/repo` plus what `gh repo view` resolves it to, lowercased, cached 10 min; empty with no GitHub remote), pure `repoOfRemote`, `prRepo`, `prInScope(url, repos)` (an empty set owns no PR), `scopePrs`, `planPrInScope` (a bare number counts only when the repo is known), `refWorkspace('wH:tCH')` → `wH`, and `headlessEnv()`: `process.env` without `HERDR_ENV`/`HERDR_PANE_ID`/`HERDR_TAB_ID`/`HERDR_WORKSPACE_ID`, for every Claude process the server starts (Agent SDK Workspace agent, Haiku turns) — herdr's Claude hook binds a session to the pane in `HERDR_PANE_ID`, so a server started in a pane would hand that pane every headless session. Tests: `scope.test.ts` (the w13P/wH leak). |
| `workspace-agent/standups.ts` | The Overview page's standups (`GET /standups`, route in `routes.ts`): one card per active agent — each started Workspace agent and each live Project/Session — with **done** (last 24 h, `WINDOW_MS`), **doing**, **blocked**. Facts: `projectFacts(o, src)` (plan todos merged in the window by `completedAt`, running/blocked todos, `stillRunning`, the blocked prompt and PRs via `Attention.shipFacts`, its `report` memory rows via `memoriesOf`, activity, the last reply's tail) and `workspaceAgentFacts(a, src)` (its approval, status and the ledger's requests touched in the window). `fingerprint` leaves out activity lines and times. `Standups.forWorkspace(id, facts, {budgetMs, repos})`: unchanged and younger than `REFRESH_MS` (30 min) → the stored words (SQLite `standups`); otherwise one `summarizeWithHaiku` turn (`askHaiku`, `readWords`), at most 3 at once and once per `MIN_GAP_MS` (2 min) per agent; a failure stores `factsOnly` (`source: 'facts'`) under the same fingerprint. The request waits up to 8 s, then answers with what's there; finished rewrites are emitted as SSE `standups`. Live fields (status, needs you, PRs, last active) always come from the current facts. Scoped like the health check: another Workspace's facts and cached rows are never used, PRs outside the repo are dropped (`scopePrs`), other repos' PR links are redacted (`redactForeignPrs`) in facts and in the words served. Gone agents lose their rows. Secrets (`redact.ts`): every text fact is redacted as gathered, the model's prompt again (`describeFacts`), and every card served (route and SSE) through `redactDeep`. Tests: `standups.test.ts` (fingerprint caching, `MIN_GAP_MS`, `REFRESH_MS`, facts-only fallback and budget + emit, scoping, secrets in facts, prompt and model output). |
| `workspace-agent/cheap-model.ts` | `askHaiku(prompt)` is the cheapest model run: one tool-less Haiku turn on your Claude Code login, not persisted, with no settings. It returns `''` when the turn ends without a result and throws when the run fails. Takes ~10 s cold and ~2 s warm. Used by routines, the close summary and the standups. |
| `workspace-agent/attention.ts` | `Attention`: the "Needs you" items per Workspace (`approval`, `blocked` with the parsed prompt, open `pr`s from the ledger and plans via `gh pr view`, and `done` = "X is asking you": only a turn end whose reply asks the user something (`asksUser`) and isn't `stillRunning`; a plain turn end makes no card, and old "X finished" cards are dropped), dismissals with a fingerprint, `merge()` (`gh pr merge --squash`, `SHEPHRD_MERGE_METHOD`). `prInfo(url)` is the one PR-status source (`gh pr view`, cached 90 s): state, checks summary and `checkCounts`, mergeable, review decision, `head`/`base`, `updatedAt`; the feed, routines, auto-close, the sweep and `GET /prs` all read it. `autoClose`: a spawned Session that is idle, not still running, with every linked PR merged is closed through the Close check (never forced) and the Workspace agent is told; if the check warns, the agent is told once instead. `prUrls`/`prFor` collect a Project's PRs. |
| `workspace-agent/phase.ts` | Whose turn it is per Project/Session (`Orchestrator.phase`): `needs-you` · `working` · `handed-off` (you or the Workspace agent sent it something — `markActed` from `send_to_session`, app prompts, answers, keys — and it hasn't finished a turn since; lapses after 15 min) · `ready-for-review` (finished with an open PR) · `idle`. `stillRunning(o)` (a non-terminal fleet tag like `[w4/6 dispatch 13/17]`, a live Worker, or a planning/running plan) counts as `working`. `asksUser(reply)`. `markDone` on each finished turn. "Needs you" shows a Project's finished/PR cards only in `ready-for-review` / `idle` (`showsCards`), so a card disappears the moment you hand the session something and returns with its next finished turn. |
| `workspace-agent/routes.ts` | `/workspaces/:id/agent` (+ `messages`, `approval`, `interrupt`), `/workspaces/:id/requests`, `/recall`, `/workspaces/:id/attention`, `/attention/dismiss`, `/attention/merge`, `/standups` (standups.ts), `/prs` (PR status for the app's chat cards, from `prInfo`'s cache), `/workspaces/:id/routines`, the Scheduled routes (`/workspaces/:id/scheduled`, `/workspaces/:id/reminders` GET/POST, `/reminders/:id/cancel`, `/reminders/:id/snooze`, PATCH `/reminders/:id`, `/routines/:id/cancel`), the hook route `/hooks/claude`, and the Session-side `/mcp/report`, `/mcp/recall`, `/mcp/routines`. Creates `Activity` and `Routines`. Streams the agent's transcript as `messages` under pane id `agent:<workspaceId>`. Sets `fleet.workspaceAgentState`, `fleet.startWorkspaceAgent` and `fleet.scheduled`. Also the tab close button's `GET /sessions/:id/close-preview` and `POST /sessions/:id/close`. |
| `scripts/fetch-logos.ts` | `node scripts/fetch-logos.ts [--from-state] [--force] [--override id=file] [--sheet out.json] [--live] [id=root …]`: runs the real logo run (headless Claude Code + scan + `sips`) outside the server, for the given roots or every Workspace the running server reports, and prints what each found. Writes into `$SHEPHRD_DATA_DIR`; the live `~/.shephrd` only with `--live` (the backfill: a server started later finds the logos recorded and runs nothing). `--sheet` feeds the Mac's `--render-logo-sheet` contact sheet; its `logos/` folder feeds `--render-sidebar <dir> --logos <dir>`. The repos are only read. |
| `scripts/e2e-reminders.ts` | `npm run e2e:reminders -w @shephrd/server` (~4 min, real clock, temp data dir, no herdr/model): a one-off "in 1m" is delivered exactly once at ~60 s; a recurring "every 1m" reschedules; after a 130 s "server down" a fresh process fires the missed recurring reminder once, not N times. Typechecked with `src` (`tsconfig.json` includes `scripts`). |
| `workspace-agent/smoke.test.ts` | Proves the test runner: `npm test` (root) → `node --test 'src/**/*.test.ts'` with `SHEPHRD_DATA_DIR` set to a fresh `mktemp -d`, and asserts `config.dataDir` is that temp dir, never `~/.shephrd`. |

`herdr/model.ts` marks a tab whose Lead pane is stamped `shephrd_parent` with its own Workspace as a tab Session
(`tabSession`: `session.inTab`, branch and kind from `shephrd_branch` / `shephrd_kind`), and still folds an older
linked-worktree workspace stamped `shephrd_parent` into its parent Workspace as Projects (`Orchestrator.session`), keeping
those agents out of `unattributed`; a self-referencing stamp never counts as the latter. `herdr/client.ts` decodes its
socket as a UTF-8 stream (`setEncoding`): decoding chunk by chunk turned a `—` split across chunks into `���`. `herdr/client.ts` adds `createWorktree`,
`removeWorktree`, `closeWorkspace`, `renameTab`. `hierarchy/auto-start.ts` now starts the headless agent (an orientation
turn) instead of a Claude tab; the tab path (`hierarchy/workspace-agent.ts`) remains only as a fallback.
Verified end to end on a scratch repo: auto-start → request → spawned worktree Session → commit → automatic report →
Close check caught unpushed commits → approval → worktree removed, ledger `done`, recall finds it.

## Cloud Sessions (cloud/)

A Session can run in its own Instabox sandbox instead of a local worktree (`spawn_session {runner: 'cloud'}`). Plan and
research: `docs/plans/cloud-agents.md`. The box never connects to the Mac; the Mac reads it.

```
spawn_session runner:cloud ──▶ sessions.ts spawnCloudSession (origin repo, branch, ledger) ──▶ cloud/session.ts spawnCloud
   ──▶ lifecycle.ts CloudBoxes.start: CapGate(caps.ts: alive boxes, today's spend) ──▶ provider.create (snapshot, plain env
       on stdin, Secret names) ──▶ exec prework.ts preworkScript (branch, brief, trust, tmux claude) ── fail ──▶ box deleted
   ──▶ herdr tab "☁︎ …" stamped shephrd_runner=cloud / shephrd_box, pane runs `instabox ssh <box> -- -t tmux new -A -s agent`
   ──▶ pane.report_agent(claude, working) ──▶ bridge.track
bridge.ts (3 s while working/blocked, 30 s list check when idle) ──exec outboxReadScript──▶ outbox.ts parse + dedupe
   ──▶ loopback POST /api/mcp/report|plan, /api/hooks/claude (X-Shephrd-Pane = mirror pane) + pane.report_agent + lease
closeSession ──▶ closeCloud ──▶ CloudBoxes.close: exec unpushedScript, refuse unless discard ──▶ provider.remove ──▶ tab
boot (index.ts startCloud) ──▶ re-track ☁︎ panes, spend reading, reap paused/stopped orphan boxes (every 30 min)
```

| File | Purpose |
|---|---|
| `cloud/provider.ts` | `BoxProvider` (create, list by meta without waking, exec a script on stdin, remove, `spentToday`, `lease`/`releaseLease`, `attachArgv`) and `FakeProvider` for tests (records calls, scripted exec replies). |
| `cloud/instabox.ts` | `InstaboxProvider` over the `instabox` CLI (`runCli`: argv only, stdin for env and scripts) + the activity-lease REST call (`INSTABOX_API_KEY`, else the CLI's sign-in; never logged). `createArgs` (`--no-vault`, `--secrets` by name, `--env-file -`, `--delete-after` capped at 24h), `boxState`, `SpendTracker` (Instabox reports per billing period: today = cost now − first reading of the UTC day, kept in `<dataDir>/cloud/spend.json`). |
| `cloud/lifecycle.ts` | `CloudBoxes`: `start` (caps in one `CapGate` slot with the create, then prework; a failure deletes the box), `close` (refuse uncommitted/unpushed/unreadable unless `discard`, then delete), `alive`, `check`. `readSettings` (env), `CloudError` (status + redacted message). |
| `cloud/bridge.ts` | `CloudBridge`: per box offset (persisted in `<dataDir>/cloud/offsets.json`), id dedupe, fixed route per kind, hook → herdr state, activity lease while working (renewed at half-life, dropped on idle), idle boxes checked by list only (never woken), gone → `unknown`. `markWorking` on prompts. |
| `cloud/outbox.ts` | Pure: `parseOutboxChunk` (complete lines only, 64 KB line cap, byte offsets), `readEntry` (kinds `report`/`plan`/`hook` only), `OutboxDedupe` (bounded), `stateForHook`, `isStale` (reports > 6 h are marked late). |
| `cloud/prework.ts` | The shell run in the box, as tested strings: `preworkScript` (brief base64, branch/repo/base validated), `outboxReadScript`/`parseOutboxRead`, `unpushedScript`/`parseUnpushed`/`describeUnpushed` (unreadable is never safe), `ATTACH_COMMAND`. |
| `cloud/caps.ts` | `readCaps` (`SHEPHRD_CLOUD_MAX` 4, `SHEPHRD_CLOUD_DAILY_USD` 5), pure `checkCaps` (unknown spend refuses; 80% warns), `CapGate`. |
| `cloud/secrets.ts` | `secretNames`, `plainEnv` (refuses credential-looking names/values), `redact` (re-exported from the shared `src/redact.ts`), `looksLikeSecret`. |
| `cloud/session.ts` | herdr glue: `cloud()` singleton (Instabox + bridge with loopback `deliver`), `spawnCloud`, `closeCloud`, `cloudActed`, `startCloud` (boot re-track + reaper), `CLOUD_FOOTER`, `shellLine`. |
| `cloud/repo.ts` | `originRepo(root)` (`owner/repo` of `origin`), `originDefault(root)`. |
| `scripts/cloud-snapshot.ts` | `npm run cloud:snapshot -w @shephrd/server -- <owner/repo>`: prep box (GitHub Secret only) → tmux, Claude Code, gh, plugin, clone + `npm ci`, onboarding/bypass settings → refuses if any sign-in file exists → `snapshot save` → box deleted. Prints `SHEPHRD_CLOUD_SNAPSHOT=…`. |

Tests: `outbox.test.ts`, `secrets.test.ts`, `caps.test.ts`, `lifecycle.test.ts` (fake provider: create args, failed setup cleanup, cap races, close refusal), `bridge.test.ts`, `prework.test.ts`. `herdr/client.ts` gained `reportAgent` (`pane.report_agent`, source `shephrd-cloud`); `herdr/model.ts` `RUNNER_TOKEN` / `BOX_TOKEN` → `SessionInfo.cloud`.

## Workspace agent playbook (playbook/)

The tunable half of the Workspace agent's instructions is data: markdown the user edits in the app (`/api/playbook`) or
by hand, and the agent can edit too. The hard rules stay in code (`workspace-agent/agent.ts`), always before the playbook.

```
start()        ──▶ effectivePlaybook(ws) ──▶ buildSystemPrompt: role + hard rules · # User playbook <user-playbook>…</user-playbook> · "hard rules win"
               ──▶ playbookSeen = fingerprintOf(effective)
turnContext()  ──▶ playbookTurnBlock(playbookSeen, ws) ──▶ changed? <user-playbook-updated> in additionalContext, playbookSeen = new
PreToolUse     ──▶ guardDecision(tool, input): never reads the playbook
```

| File | What |
|---|---|
| `playbook/default.ts` | `DEFAULT_PLAYBOOK`: the seeded global playbook (User rules, Ship it or drop it, For every request, Reports and updates, Done means delivered, Waiting, Style). |
| `playbook/store.ts` | Files under `<dataDir>/playbook/` (`global.md`, `workspaces/<id>.md`, `history.jsonl`), read fresh on every call; atomic writes (tmp + rename). `readPlaybookView`, `editPlaybook` (replace / set-section / append-rule / remove-rule / reset; a no-op records nothing; an agent's set-section/replace returns `removed` bullets), `undoPlaybookChange` (only while the file still reads as that change left it, else 409), `effectivePlaybook`, `layerPlaybook`, `fingerprintOf`, `playbookFingerprint`, the pure markdown helpers `setSection` / `appendRule` / `removeRule`, `PlaybookError` (`status` 400/404/409), and `onPlaybookChange` listeners. `workspaceId` must match `/^[\w.-]+$/`. |
| `playbook/compose.ts` | `sanitizePlaybook` (drops literal `<user-playbook>` tags so the text can't leave its block), `userPlaybookSection` (the system prompt's `# User playbook`), `playbookTurnBlock(prevFingerprint, workspaceId)` (the next-turn `<user-playbook-updated>` block, or null). |
| `playbook/routes.ts` | `GET/PUT /playbook`, `POST /playbook/undo`; emits `playbook` `{workspaceId}` on every recorded change (from any caller). Mounted in `http/routes.ts`. |
| `playbook/agent-tools.ts` | The agent's own tools, shared by the SDK agent (`agent.ts` `read_playbook` / `update_playbook`) and the plugin MCP (`GET/POST /api/mcp/playbook`): `agentReadPlaybook(workspaceId, scope?)` (effective, global, override, last 10 changes without full texts) and `agentUpdatePlaybook(workspaceId, args)` (set-section / append-rule / remove-rule / undo as `by: 'agent'`; `replace`/`reset` rejected; scope defaults to global; `reason` required except undo; undo only of a change visible to this Workspace; returns `{changeId, op, scope, section, rule, removed, note}`). Throws `PlaybookError`. |
| `playbook/agent-tools.test.ts` | The agent tool handlers: history with the reason, workspace scope, `removed` on remove-rule/set-section/undo, cross-Workspace undo refused, replace/reset rejected, the prompt guidance. |
| `playbook/playbook.test.ts` | `npm test -w @shephrd/server` (`node --test`): seed, prompt injection, layering, next-turn pickup (tool and hand edits), history/undo, remove-rule, hard rules over a hostile playbook. Sets `SHEPHRD_DATA_DIR` to a temp dir before importing server modules. |

## HTML artifacts (artifacts/)

Self-contained pages agents publish for the in-app browser (docs/API.md "Artifacts").

```
plugin publish_artifact ──POST /mcp/artifacts (X-Shephrd-Pane)──▶ resolveCaller ──publisherFor (roots from herdr)──▶ store.publishArtifact
headless Workspace agent publish_artifact (agent.ts) ─────────────────────────────────────────────────────────────▶   │ copy / render .md
                                                     <dataDir>/artifacts/<ws>/<id>/ + table `artifacts` ◀──────────────┘ ──▶ SSE `artifact`
apps (localhost, and the LAN with a token) ──GET /artifacts?workspace= · GET /artifacts/:id/<file>──▶ ARTIFACT_HEADERS + meta CSP
```

| File | Purpose |
|---|---|
| `src/artifacts/store.ts` | Table `artifacts` (`id`, `workspace_id`, `orchestrator_id`, `updated_at`, JSON). `readPublish` (validates the body: `title`, exactly one of `path`/`content`, `kind`, `format`), `publishArtifact(req, publisher)` (stages into a hidden temp folder then renames over the old one; republish by `id` keeps id/owner/createdAt and bumps `version`; only the owner or the Workspace agent), `resolveSource` (realpath inside the publisher's `roots`, else 403; a claimed `cwd` counts only inside them), the folder walk (skips dotfiles, `node_modules`, symlinks; `LIMITS` 200 files / 25 MB → 413), `listArtifacts`, `getArtifact`, `artifactFile(a, rel)` (refuses `..`, dotfiles, backslashes and anything whose real path leaves the folder), `compactArtifact`, `ArtifactError`. |
| `src/artifacts/markdown.ts` | Dependency-free Markdown → HTML: headings (with ids), paragraphs, emphasis, code spans/fences, links/images (`safeUrl`: http(s), mailto, relative, `data:image/…` only), block quotes, nested and task lists, GFM tables, rules. All text escaped; raw HTML shows as text. `markdownPage(title, md)`: a whole page with inline light/dark CSS. |
| `src/artifacts/routes.ts` | `artifactRouter(fleet)` (mounted in `http/routes.ts` before `/mcp`, with a 26 MB JSON limit on `/mcp/artifacts`): the list, the file route (`/artifacts/:id{/*file}`, bare id → 301 to the slash), `POST/GET /mcp/artifacts`. `ARTIFACT_CSP` / `ARTIFACT_META_CSP` / `ARTIFACT_HEADERS`, `withMetaCsp(html)` (meta policy first in `<head>`), `publishRoots` / `publisherFor` (pane cwd from herdr, Session checkout, Workspace root, `tempRoots()`), `publishAndAnnounce` (also used by the headless Workspace agent's tool), `publishReply`, `ARTIFACT_TOOL_HELP` (the tool description shared with the plugin's). |
| `src/artifacts/artifacts.test.ts` | Publish (file, Markdown, folder with assets, inline), roots and symlink escapes, body validation, republish ownership, per-Workspace lists, `artifactFile` traversal, the example artifacts (`docs/plans/speed.md`, `docs/artifacts/examples/speed-report.html`), Markdown escaping, and the routes with a stand-in Fleet (MCP scope, list, CSP and security headers, meta injection, redirect, assets). |
| `src/artifacts/e2e.test.ts` | The plugin's real stdio MCP process → the guarded localhost API → store → served page; the page's requests (`Origin: null`) refused by the guard; then the real LAN app: 401 without a token, list and page with one, agent routes 404. |
| `scripts/demo-artifacts.ts` | `npm run demo:artifacts -w @shephrd/server -- <workspaceId>`: publishes the two example artifacts into `SHEPHRD_DATA_DIR` (default `~/.shephrd`) as the Workspace agent. |

`lan/app.ts` gained a `subtree()` allowlist entry for `/api/artifacts/:id/*` (plain segments only: no `.`/`..`, dotfiles, or
encoded `.`, `/`, `\`), plus `/api/artifacts` and `/api/artifacts/:id`; `lan.test.ts` covers it. The headless Workspace agent
has `publish_artifact` / `list_artifacts` in its in-process MCP (`workspace-agent/agent.ts`; roots: the Workspace root, every
Session checkout, the temp dir) and a line about them in `role()`.

## Phone access (lan/)

Opt-in second listener for the iPhone app (`mobile/`), on the Mac's LAN IP, default port 4849, TLS with a pinned self-signed
certificate. Off by default. Routes, pairing and token rules: docs/API.md "Phone access (LAN)".

```
index.ts ── apiRouter(fleet) ─┬── localhost app: localOnly (guard.ts, unchanged) → /api/lan (lanRouter) → /api
                              └── LanListener (opt-in) → https on <lan ip>:4849 → createLanApp:
                                   Host/Origin check → POST /lan/pair → Bearer token → LAN_ALLOWLIST → same apiRouter
```

| File | Purpose |
|---|---|
| `src/lan/app.ts` | `createLanApp({api, devices, pairing, host})`: the LAN listener's Express app and its own guard, in order: Host must be the bound IP, any Origin and every preflight refused, `POST /lan/pair` (rate-limited 5/min per address, 20/min overall), Bearer token (401 before routing), `LAN_ALLOWLIST` (exact, case-sensitive; else 404), then the shared API router. `GET /api/lan/me`. `endDevice(id)` ends a revoked device's open responses (its SSE stream). `isAllowed(method, path)`. |
| `src/lan/devices.ts` | `LanDevices` (table `lan_devices`): `issue(name)` → `{device, token}` where the token is `<id>.<secret>` and only sha256(secret) is stored; `verify(token)` (constant-time, expired/revoked → null, `lastSeenAt` written at most once a minute); `revoke`, `list`, `get`. Takes the `DatabaseSync` and a clock, so tests use `:memory:`. TTL 30 days, `SHEPHRD_LAN_TOKEN_DAYS`. |
| `src/lan/pairing.ts` | `Pairing`: one open 10-character Crockford base32 code at a time (5 min, single use, burnt after 10 wrong guesses, hash compared in constant time). `normalizeCode`, `formatCode`. `RateLimiter` (fixed window). |
| `src/lan/listener.ts` | `LanListener`: the lifecycle. `init()` (starts if `<dataDir>/lan/settings.json` says enabled or `SHEPHRD_LAN=1`), `setEnabled(on)` (persisted; serialized so on/off/on can't leave two servers; off closes every connection), `startPairing()`, `revoke(id)`, `status()` → `LanStatus`. `detectLanHost()` (`SHEPHRD_LAN_HOST` if it is one of this Mac's non-internal IPv4 addresses, else en0's private IPv4, else the first private one; never a wildcard or loopback), `lanPort()`. Certificate: `/usr/bin/openssl req -x509 -newkey rsa:2048` once into `<dataDir>/lan/` (RSA because LibreSSL writes EC keys with explicit curve parameters, which Apple's TLS refuses); falls back to HTTP if that fails. |
| `src/lan/routes.ts` | `lanRouter(lan)`: `/api/lan` management (status, on/off, pairing, revoke), mounted on the localhost app only. |
| `src/lan/lan.test.ts` | 401 on every route without a token (GETs too), allowlist (the read-only "Needs you" feed per Workspace is allowed, its dismiss/merge are not; `GET /api/standups` is allowed, nothing else under it; every non-listed route of the real API → 404 and never reaches it, case and trailing tricks included), Host/Origin/preflight, pairing (once, wrong code, expiry, burn after 10, rate limit 429), token hash-only storage, revoke (ends the SSE stream), expiry, bind address detection, and the localhost guard unchanged (LAN Host refused, `X-Shephrd` still required, a Bearer token is no substitute). |

## Files (fleet engine, from Fleet HQ)

| File | Purpose |
|---|---|
| `src/index.ts` | Boots `Fleet`, mounts the guard and `/api`, and serves `apps/web/dist` when it has been built. |
| `src/config.ts` | Port (4747), herdr socket path, data dir (`~/.fleet-hq`), and timings (including `statusCheckMs`, 5 min, and `statusCheckFirstMs`). Environment overrides: `FLEET_HQ_PORT`, `HERDR_SOCKET_PATH`, `FLEET_HQ_DATA_DIR`. |
| `src/fleet.ts` | `Fleet`: holds the live `FleetState`, keeps the activity clock across snapshots, turns Verdict transitions and opened PRs into Group chat Updates, and polls transcripts. `post()` writes an Update on an Orchestrator's behalf (the PA's `post_update` tool uses it); `postPa()` writes the PA's own `pa-command` / `pa-action` announcements, tagged with their `origin`. Emits `event` with a `ServerEvent`. It is the `CheckSource` for Status checks (`orchestrators`, `tabLabel`, `lastMessage`, `lastMoved`), owns the `LayaRunner` and `StatusChecks`, copies each Orchestrator's latest `verdict` onto `state`, and mirrors Laya's status in `state.laya`. `publishState()` goes through `StatePublisher`: a `state-patch` when only Workspaces' fields changed, else a whole `state`. Its transcript poll prunes trackers with `pruneTrackers` (by age), never drops one just because no pane holds it. |
| `src/state-patch.ts` | `StatePublisher.next(state, now)`: the `/api/events` event for a change to `fleet.state`, or null when nothing changed. Diffs each Workspace's top-level fields as JSON; same Workspaces in the same order and same herdr and Laya fields → `state-patch` with the changed fields (`null` for one that went away), anything else or the first change after `resyncMs` (5 min) → whole `state`. Tests: `state-patch.test.ts`. |
| `src/herdr/client.ts` | Socket client. `request()` opens one connection per call. `HerdrWatcher` holds a reconnecting `events.subscribe` stream. Also has the typed helpers `getSnapshot`, `readPane`, `promptAgent`, `sendKeys`, `focusAgent`, and for tabs opened and closed from the app `createTab` (returns the tab and its root pane), `closeTab`, `closePane` (a Worker's pane when its tab closes) and `startAgent`. Over the socket `agent.start` returns before the agent is ready, and `agent.wait` already matches the bare shell as idle, so `startAgent` polls `agent.get` until herdr reports that kind `interactive_ready`. |
| `src/herdr/types.ts` | The subset of herdr's snapshot schema (protocol 19) that fleet-hq reads, including `layouts[]` (pane rects) and pane/agent `tokens`. `RawHerdrSnapshot` / `RawHerdrAgent` are the payload as herdr sends it (`agent` may be absent or null); `HerdrSnapshot` is the normalized one everything past `getSnapshot` reads. Full schema: `herdr api schema --json`. |
| `src/herdr/model.ts` | `buildWorkspaces()` does the mapping: herdr workspace → Workspace, tab → Orchestrator, unstamped agent → `Agent`. `hasParentStamp()` / `parentStamp()` read `tokens.fleet_parent` and `tokens.fleet_role`. `spawnCountsByTab()` builds each Orchestrator's Spawn count. `plannerDeclaration()` reads the Lead agent's Planner declaration (`tokens.fleet_planners`, whole numbers only), which `buildWorkspaces()` adds to `spawnCount.planners` as `inProcess`. `unattributedByRepo()` counts Unattributed agents per repo key (`worktree.repo_key`, or the workspace id when herdr has no repo info), so every Workspace on a repo gets the same `unattributed`. `cleanTitle()` strips spinner glyphs from titles. `agentHandles()` gives each agent of a tab its `@handle`. `normalizeSnapshot()` (called by `getSnapshot`) fills every agent's kind through `agentKind()`: herdr sends `agent` as `string \| null` and leaves it out while a tab starts, so it becomes `UNKNOWN_AGENT_KIND` (`unknown`) rather than reaching the wire with no `kind`. Tests: `model.test.ts`. |
| `src/rich-ui/parse.ts` | `parseRich(text, { streaming })`: splits a message on ```` ```ui ```` fences (info string exactly `ui`; fences inside other code blocks are ignored) into `RichSegment`s. Each block is size-checked, `JSON.parse`d and validated. An unterminated block at the end is `pending` while streaming, else `invalid`. Returns `undefined` when nothing is rich, so `ChatMessage.rich` stays absent. `upgradeMarkdown(segments)` runs the markdown auto-upgrade (`upgrade.ts`) on the markdown segments. |
| `src/rich-ui/validate.ts` | `validateBlock(raw)` → `{ nodes }` or `{ error }`; `validateNode(raw)`. Sanitizes against the catalog: unknown type or bad props become a `Markdown` fallback (`fallbackNode`), `Checklist` becomes `StatusList`, and `LIMITS` are enforced (depth, nodes, rows, columns, string length, block bytes). Lenient about inline props, string columns and bare or array rows. `coerceCell` coerces `bool` and `tags` cells only. `normalizeBeforeAfter` fills `mark` / `changed` on after rows by `rowKey`, comparing normalized values (`cellEqual`: `'t'` = `true`, `'{a}'` = `['a']`), and falls back to row index when the key is missing or repeats. |
| `src/rich-ui/upgrade.ts` | Markdown auto-upgrade (`source: 'auto'`). `upgradeText(md)` / `upgradeSegments(segs)`: GFM pipe tables outside code fences become `Table` nodes (column kind inferred: `bool`, `number`, `id`, `tags`, else text; alignment colons kept, numbers trailing; `**`/backticks/`~~` stripped), and a `Before` label + table, optional one-line note, `After` label + table becomes one `BeforeAfter`. Built as raw props and passed through `validateNode`, so coercion and the before/after diff match the ```` ```ui ```` path. Conservative: a malformed table or an unclear shape stays markdown and no line is dropped. `TABLE_HINT` is the cheap delimiter-row pre-check. |
| `src/rich-ui/attach.ts` | `withRich(msg, { streaming })`: sets or clears `msg.rich` in place for `assistant` messages only (never user/system/tool), skipping the parse when `mightBeRich` finds neither a ```` ```ui ```` fence nor a table delimiter row. Results are cached by (streaming, text), since OpenCode re-reads whole sessions. Called by both transcript trackers whenever an assistant message's text is created or changes. |
| `src/rich-ui/fixtures.ts` | The prod DB change reply as a ```` ```ui ```` message and as plain markdown, for tests and demos. |
| `src/rich-ui/index.ts` | Barrel. |
| `src/transcripts/claude.ts` | `TranscriptTracker` reads Claude Code JSONL incrementally and turns it into `ChatMessage`s. `getTracker(sessionId, cwd, {pane: true})` (what `Fleet.trackerFor` uses for herdr panes) refuses a headless transcript (`isHeadlessTranscript`: only `sdk-*` entrypoints, never `cli`): a pane runs interactive Claude Code, so such a binding is herdr attributing the server's own Agent SDK session to the pane, and reading it would give the pane another Workspace's conversation and PRs. The Workspace agent's own view (`routes.ts`) still reads it. It groups tool calls, drops thinking and tool results, and dedupes PR links. Assistant messages get `rich` via `withRich` (never streaming: each JSONL line is a complete text block). A message absorbed mid-turn (a `queued_command` attachment, never a `user` line) is read as a `user` message where it was absorbed. Trackers live in one registry: `getTracker` stamps `usedAt`, and `pruneTrackers(keep, now, idleMs)` drops only trackers that no live pane holds and nobody has asked for in `TRACKER_IDLE_MS` (10 min). The Workspace agents' headless sessions and Workers' transcripts have no pane in the fleet poll; dropping their trackers every tick re-parsed whole JSONLs and re-sent every message (docs/plans/speed.md H1; regression test `trackers.test.ts`). It also keeps, off the wire, `sessionTargets` (the Session each `send_to_session` / `spawn_session` call acted on, from its result; `sessionTargetOf`) and `apiErrors` (assistant messages with `isApiErrorMessage`), for `ack.ts`. |
| `src/feed/store.ts` | `node:sqlite` store for Group chat posts (`addPost`, `listPosts`), keyed by herdr workspace id. The column is still named `namespace_id`; rows from before the Workspace model are orphaned, not migrated. `orchestrator_id` and `origin` (the PA's prompted/unprompted tag) are added in place on older databases. |
| `src/feed/updates.ts` | `updateFor(prev, verdict, label)`: the pure Group chat rule deciding which Update, if any, a Verdict calls for, and its template text. |
| `src/http/guard.ts` | `localOnly` middleware: loopback Host only, same-origin Origin, and an `X-Fleet-HQ: 1` header on writes. |
| `src/http/routes.ts` | REST + SSE API (below). Creates the `Pa` and forwards its events onto `fleet`'s `event` stream, and mounts the PA tools router at `/pa/tools`. |
| `src/pa/pa.ts` | `Pa`: the one global PA chat. Queues turns (one at a time), prefixes each with the Workspace the user is in, streams the reply as SSE events, and persists the chat to `<dataDir>/pa/chat.jsonl`. `detect()` re-checks for acpx and a harness before every turn and reports what's missing as `PaStatus.problem`. `setSettings()` switches harness or model (refused with `PaBusyError` while a turn is queued) and posts a system message when the PA's memory starts fresh. Since #11: carries each turn's `PaOrigin` (`send(text, ws, origin = 'prompted')`; `origin()` answers for the tools), holds `STANDING_INSTRUCTIONS` and the system prompt that points it at Fleet HQ's tools first, writes `<dataDir>/pa/mcp.json` on start, reports `starting` while `ensureSession` runs, and keeps each reply's tool calls (`PaMessage.tools`) through `ToolLog`, which announces every `execute` call (the raw shell / herdr CLI fallback) in the Group chat once its command is known. Since #12: `send(…, via)` tags a Group chat turn, and its reply and any error, with `via: 'group-chat'`; the context line tells the PA its reply is shown there; the system prompt says how to "tell every Orchestrator" (one `send_message` each, then `read_pane` to report who confirmed); a finished reply gets `endedAt`. Since #13: `wake(label, prompt, ws, ifIdle, via?)` runs an unprompted turn for a Status check Verdict, shows `label` as a system line in place of a user turn, and resolves with the reply (`turn()` now returns it); it starts nothing when the PA can't run or, with `ifIdle`, is busy. Stalled wakes pass `via: 'group-chat'`, so the label and the PA's reply show in that Workspace's Group chat; Needs-you / Run-done wakes don't, because their reply is posted as the Update itself. The constructor registers the PA with `fleet.attachPa()`. |
| `src/pa/tools.ts` | `paToolsRouter`: Fleet HQ's tools for the PA, under `/api/pa/tools` (below). Orchestrators are found by tab id, Lead pane id or channel name. `message` and `revive` are announced as `pa-action` posts with the turn's origin; nothing enforces the Standing instructions (docs/adr/0003). |
| `src/pa/mcp.ts` | Standalone stdio MCP server (its own Node process, no server imports) that acpx loads into the PA's session through `--mcp-config`. Tools `list_agents`, `read_pane`, `send_message`, `send_revive_request`, `post_update`, each one HTTP call to `127.0.0.1:$FLEET_HQ_PORT/api/pa/tools` with `X-Fleet-HQ: 1`. |
| `src/pa/wake.ts` | Verdicts wake the PA (#13): `updatePrompt` (Needs-you / Run-done: write the Update's text only, no tools), `stalledPrompt` (Stalled: digest, Verdict, Standing instructions; it may send one Revive request), `wakeLabel` (the system line the PA chat shows for a Verdict-woken turn), `updateText` (cleans the reply), `STALLED_WAKE_MS` (1 hour), `UPDATE_TEXT_TIMEOUT_MS` (60 s), and `StalledGate`, the per-Orchestrator hourly gate on Fleet HQ's own wakes, persisted in `<dataDir>/pa/stalled-wakes.json`. |
| `src/pa/settings.ts` | The PA settings file `<dataDir>/pa/settings.json`: `readSettings`, `writeSettings` (atomic rename) and `parseSettings`, which validates a `PUT /api/pa/settings` body and refuses a model id that could be read as an acpx flag. `backgroundHarness()` is the harness Fleet HQ's own background agents (prompt parser, Workspace profiler) run on: the PA's choice when installed, else the first installed. |
| `src/triage/laya-worker.ts` | Laya's own thread: imports `@receptron/laya` there (so a missing native binary can't stop boot), loads the model and answers `ask` (Verdict) and `noul` (any yes/no questions) requests from `LayaRunner` by message. |
| `src/triage/status-check.ts` | `StatusChecks`: the 5-minute loop, plus `checkSoon(id)`, which re-checks one Orchestrator ~4 s after the fleet engine sees its members', spawned agents' or label change, so a Verdict never stays stale for a whole interval. Every Orchestrator, one at a time, gets a digest, Laya's answer and a `Verdict`, logged and copied onto `state`. `correct()` records the Verdict chip's "wrong" (a `CorrectionError`, sent as 409, once a newer check has replaced that Verdict). `VERDICTS` lists the five names. |
| `src/triage/digest.ts` | `digestFacts()` (the hard facts: label tags, statuses, Spawn count, `needsYou`, time since movement, the Lead agent's last message) and `layaState()`, the compact object Laya reads, facts first and the last message last so 512-token truncation drops the message. `fleetTag()` splits a label's leading tag into terminal (`[done …]`, `[failed …]`) or running. `hasActiveRun()` (the planner total includes declared in-process planners, so a Workflow planning run with no panes is active), `STALL_MS`. |
| `src/triage/facts.ts` | Facts overrule Laya: `decidingFact()` (blocked → Needs-you, terminal tag → Run-done), `ruledOut()` (Verdicts the facts exclude), `decide()` (Laya's best open answer, or Needs-you when Laya's "asking you" ≥ `ASKS_YOU` and nobody is working), and `factsOnly()` for when Laya can't run. |
| `src/triage/laya.ts` | `LayaRunner`: runs Laya in a worker thread (`laya-worker.ts`), so its ~7 s model load never blocks herdr refreshes or the API. It loads lazily, keeps the worker warm, runs calls serially, and reports `LayaStatus`. Never downloads weights; `layaModelDir()` is `LAYA_MODEL_DIR` or the package's cache path. `ask()` runs one phrasing. `noul(state, questions)` asks yes/no questions about any state (the Close check), queued behind Status checks, and returns P(yes) per key. |
| `src/tabs/close-check.ts` | The Close check, run before a tab is closed from the app: agents working or waiting on you, live Spawned agents, uncommitted or unpushed work in each agent's checkout (`git`; changes are always a warning, since agents often edit through the shell and no Edit call records it), PRs in the recent log that are still open (`gh pr view`, up to 8), and Laya's read of the Lead agent's last reply (`unsaved` ≥ 0.6, `pending` ≥ 0.55; measured in the file's comment). Only the last reply goes to Laya: with the turns before it, Laya reads your last instruction as pending work. Any `warn` finding pauses the close. `Fleet.closeCheck(o)` runs it. `git` and `gh` run on acpx's `SEARCH_PATH`, which adds Homebrew's bins. |
| `src/tabs/close-preview.ts` | The tab close button's decision, pure and unit-tested (`close-preview.test.ts`, plus `close-git.test.ts` for `unsavedFacts` on real repos). `previewFacts` decides `active` (working, waiting, `stillRunning`, live Workers, unsaved worktree) and `lossy` (unsaved). `withSummary` adds the model's lines within `SUMMARY_BUDGET_MS` (3 s), giving `timeout` or `failed` with the facts unchanged. `readSummary` returns 2–4 plain lines. `summaryPrompt` tells the model not to state counts or branches. `describeUnsaved` is the wording `closeSession` refuses with. |
| `src/tabs/new-tab.ts` | What a tab opened from the app needs besides herdr calls: `tabLabelFrom(prompt)` (first line, cut at 48 characters on a word boundary), `freeAgentName(kind, snapshot)` (the kind, else `kind-2`, `kind-3`…), `checkImages` (PNG/JPEG/GIF/WebP, at most 8, 10 MB each), `saveImages` (to `<dataDir>/uploads/<uuid>/`) and `withImagePaths` (appends their paths to the first Message for the agent to open). Also `imagePathsIn(text)` (absolute image paths in a message, spaces allowed, that exist) and `imageBlocks(text)` (those as base64 image blocks ≤ 5 MB, for the Workspace agent). |
| `src/triage/questions.ts` | The Verdict and "asking you" questions in several phrasings (`PHRASINGS`), and `PHRASING`, the one Status checks use. |
| `src/triage/log.ts` | JSONL logs in `<dataDir>/triage/`: `checks.jsonl` (facts, Laya's state, phrasing, Verdict) and `corrections.jsonl`. `readLog()`. |
| `src/triage/eval.ts` | CLI, never run by the server or CI: `node src/triage/eval.ts <labels.json> [checks.jsonl]` measures every phrasing on labelled checks, Laya's raw answer separately from the final Verdict. |
| `src/workspaces/open.ts` | Opening Workspaces on repos (`GET /workspaces/known`, `POST /workspaces`, both also on the LAN). `checkRoot(input, {home?, open})` → the real path or `RootError` (`status` 400/403/404/409/422, `workspaceId` on 409): rejects `..` in the raw input, expands `~/`, resolves symlinks, must be strictly inside home, a directory with a `.git` **directory** (no linked worktrees), and not already open. `knownRoots(db, opts)`: `workspace_agents` roots, newest first, one per root, that pass `checkRoot`. `Fleet.openWorkspace` runs `checkRoot`, then `createWorkspace` (herdr `workspace.create`), then `sync()`; `Fleet.knownWorkspaces` adds profile names. Never clones or creates a repo. |
| `src/workspaces/profile.ts` | `WorkspaceProfiler`: the background agent behind `Workspace.profile` (name and description; logos moved to `logos.ts`). `Fleet` calls `observe(roots)` on every snapshot (a root never seen is refreshed), `refreshAll(roots)` when the app starts (the first snapshot, and `POST /workspaces/refresh` when the web app opens; at most once per root per 10 minutes), and `profile(root, logoUrl)` to read it. A refresh is queued (one root at a time, never on the snapshot path): it shows `syncing` while `syncRepo` runs, then re-profiles **only when HEAD differs from the sha the profile was read at** (`profiling`), keeping the old profile on screen meanwhile. A failed profile keeps no sha, so the next refresh tries again; a failed re-profile keeps the last good one at its old sha. Each run is one `execPrompt` (acpx `exec`, no saved session) in the repo with `readOnly` tools on the background harness (Haiku on Claude Code), which replies `{name, description}`. The GitHub repo comes from `git remote` (`remoteRepo`, `gitHubRepo`), never the model. Results (with `sha` and the latest `sync`) are kept per root in `<dataDir>/workspaces/profiles.json`. `profilable(root)`: the home directory and `/` are never profiled (nor given a logo). |
| `src/workspaces/logos.ts` | `LogoFetcher`, the Workspace logo run. **Trigger**: `observe(workspaces, profilable)` on every snapshot queues a Workspace when `shouldFetch` says so: never seen (a new Workspace, or an existing one with no logo: the backfill), its root changed, its logo file is gone, or its last `none`/`failed` attempt is older than `RETRY_MS` (24 h). A found logo is never fetched again except by `refetch(id, root)` ("Refetch logo"), and a refetch that finds nothing keeps the old logo. `override(id, root, file)` stores a per-Workspace manual logo (kind `manual`), only for a repo with no usable logo of its own. `observe` takes each Workspace's `names` (label, profile name) for the brand filter. One run at a time, never on the snapshot path. **Run**: one headless `execPrompt` (acpx `exec`, `readOnly`, cwd = that Workspace's root, Haiku on Claude Code; the same mechanism as the profiler) that replies `{candidates}` (`readCandidates`), merged with `scanLogos` and ranked by `discoverLogos`; a failed agent turn still leaves the scan. Then the GitHub organisation avatar (`gh api users/<owner>`, public API fallback; a person's avatar is not a logo). Nothing is generated: with nothing found the status is `none` and clients draw a monogram. **Store**: the original to `<dataDir>/logos/<workspaceId>.<ext>` and `sips` makes `<id>-256.png` (an SVG/ICNS that can't be rendered is skipped); SQLite `workspace_logos` holds `LogoRecord` (root, status, kind, source path, files, `foundAt`, `attemptedAt`, error). `logo(id, root)` → wire `WorkspaceLogo` (only for the root it was found for), `file(id, root, original)`. Deps (`agent`, `github`, `avatar`, `normalize`, `now`) are injectable for tests. The target repo is never written to. |
| `src/workspaces/logo-discovery.ts` | Finding a logo without a model, and ranking any candidate: `scanLogos(root)` (BFS ≤ 7 levels / 40k entries; skips dot folders except `.github`, `node_modules`, build output, tests and fixtures; never follows a symlinked folder), `classify(rel)` → `WorkspaceLogoKind`, README images (`![..](..)`, `<img src>`; logo-ish names only), manifest icons (package.json/electron-builder, Expo `app.json`, web manifests, `tauri.conf.json`), `imageSize` (PNG/GIF/JPEG/WebP/ICO headers), `insideRoot` (real path inside the root's real path, ≤ 5 MB, image extension), `rankLogos` (kind › full icon before an `.icon` layer › SVG › square › larger › shallower › name), `discoverLogos(root, agentPaths, names)`. Own-logo filters (`ownLogo`), from the first real backfill: `foreignFolder` (a folder that isn't an asset/app/platform folder or one of the project's names: a portfolio's `public/<client>/`, a vendored `agent/skills/…`, an icon set's `icons/data/`), `otherBrand` (a logo named after anything but the project, e.g. `microsoft-logo.svg`; `projectTokens` = repo folder, package.json/app.json names, Xcode app folders, the Workspace's label and profile name), `TEMPLATE_DEFAULTS` (sha256 of framework template icons, e.g. create-expo-app's `icon.png`). Icon Composer `.icon` bundles give their layers (`icon.json`) as app icons; any image in a `logo/`, `logos/` or `brand/` folder is a logo. The agent's paths pass the same filters. |
| `src/workspaces/logo-ground.ts` | `decodePng` (8-bit, non-interlaced, all five filters; no dependency) and `logoGround(png)`: `dark` for light marks on a mostly transparent image, `light` for dark marks, null for opaque or mid-tone. Measured once per stored logo and sent as `WorkspaceLogo.ground`, so a white glyph is never drawn on white. |
| `src/workspaces/logo-routes.ts` | `logoRouter(fleet)`: `GET /workspaces/:id/logo` (PNG or `?original=1`, sandbox CSP, `sendFile` with a `root` because `send` refuses `~/.shephrd` paths) and `POST /workspaces/:id/logo/refetch`. Mounted by `http/routes.ts` behind `guard.ts`. |
| `src/workspaces/logos.test.ts` | Ranking on fixture repos built in a temp dir (svg › png, app icon › favicon, largest square, og last, none → monogram, skipped folders, mipmap/icns/Expo/README, agent paths outside the repo or through a symlink refused), the trigger (once per new Workspace, backfill after a restart, `none` retried only after `RETRY_MS`, refetch, root change, agent failure → scan, scoping, GitHub avatar), and the routes (guard header, 202/404/400, LAN allowlist: GET yes, refetch no). |
| `src/workspaces/sync.ts` | `syncRepo(root, canPull)`: `git fetch` the current branch's upstream remote, then `merge --ff-only` it, only when the branch has an upstream, no commits of its own, no uncommitted changes to tracked files, and `canPull()` (no agent of a Workspace on that root is `working`). Anything else is left alone and explained in `WorkspaceSync.note`. Never merges, rebases or stashes; git never prompts for credentials. `headOf(root)`. |
| `src/prompts/parse.ts` | `PromptParser`: sends a blocked pane's screen to a model through acpx and reads back `{question, options[{key, label, description}], freeText}`, so the blocked panel shows one button per option. It uses one named, tool-less session (`fleet-hq-prompts-<agent>` in `<dataDir>/prompts/home`, `mcpConfig: null`) on the PA's harness, with Haiku on Claude Code. The session is kept warm (~6 s per parse; the first also starts the harness) and replaced every 20 parses. Parses run one at a time and are cached per pane by the screen's last 30 lines. `readReply()` validates the model's JSON. |
| `src/pa/acpx.ts` | Child-process driver for acpx (never a dependency; it must be on PATH). `ensureSession` (waits up to 6 minutes: a first start can spend minutes fetching the adapter), `runPrompt` (prompt over stdin, parses `agent_message_chunk` updates, `tool_call` / `tool_call_update` as `AcpToolEvent`s, and the final `stopReason`; other updates are ignored), `cancelPrompt`, `PA_AGENTS`, `detectAgents` (every installed harness, Claude Code first), `detectAgent` (the first of those) and `which`. `AcpxTarget.model` becomes `--model`; null passes no flag. `AcpxTarget.mcpConfig: null` makes a tool-less target (`--deny-all --allowed-tools ""`), used by the prompt parser; adding `readOnly: true` allows Read, Glob and Grep instead (`--approve-reads`, everything else denied), used by the Workspace profiler. `execPrompt` is a one-shot prompt with no saved session (`acpx <agent> exec`). `newSession` replaces a named session with a fresh one. Lookups and the child PATH add `~/.local/bin` and `~/.claude/local`, which launchd's PATH lacks. |

## Mapping rules (model.ts)

Terms follow `CONTEXT.md`.

- **Workspace** = exactly one herdr workspace, id = herdr workspace id. Workspaces whose
  `worktree.is_linked_worktree` is true (Worktree workspaces) are dropped. Workspaces with no
  `worktree` info (plain directories) are kept. Two workspaces on the same repo are two Workspaces.
- **Orchestrator** = a tab holding at least one agent without a Parent stamp (`tokens.fleet_parent`
  on the agent or its pane). id = herdr tab id. Tabs with only a shell, or only stamped agents, are hidden.
- **Lead agent** = the leftmost unstamped agent in the tab, by `layouts[].panes[].rect.x` then `.y`
  (never pane-id order). Panes missing from the layout sort last. It is `agents[0]` / `leadPaneId`.
- **Agent kind** = herdr's `agent`, or `unknown` while herdr has not detected it (a starting tab). Never absent:
  the Mac app used to skip such an agent as undecodable ("1 event didn't decode"), and an unnamed one made
  `agentHandles()` throw.
- **Spawned agents** (stamped) never become channels or feed authors.
- **Spawn count** = live stamped agents, counted on the tab that holds their `fleet_parent` pane. The
  pane is looked up across every workspace, because a Task agent usually lives in a Worktree workspace.
  `fleet_role=planner` counts as a planner; anything else, including no role, counts as a task agent.
  `working` and `blocked` are tallied; `idle`, `done` and `unknown` count only in `total` (`done` is
  herdr's idle state on an unseen tab, so it must count like `idle`). A stamp whose parent pane is gone is unattributed and counted
  in no Spawn count.
- **Unattributed agents** = `Workspace.unattributed`, in two kinds kept apart: `unstamped` (an agent in a
  Worktree workspace with no Parent stamp) and `parentGone` (a stamped agent, in any workspace, whose parent
  pane no longer exists). Worktree workspaces aren't Workspaces, so they are matched by `worktree.repo_key`,
  and every Workspace on that repo shows the same count. Never added to a Spawn count.
- **needsYou** = the Lead agent is blocked, or any Spawned agent is. The sidebar, the rail badge and the
  dock badge all read this one field.
- **Channel name** = tab label. herdr's numeric default labels ("1", "20") fall back to the Lead
  agent's cleaned terminal title, then its kind. Agents in a tab with several agents get a `label / topic` name.
- **`@handle`** = the agent's herdr name (`herdr agent rename`) with anything outside `[A-Za-z0-9_-]` turned into `-`,
  or, when unnamed, its kind, numbered in leftmost order when the tab holds several of that kind (`claude`, `claude-2`).
  Handles are unique within a tab, case-insensitively; a clash gets a `-2`, `-3` suffix.

## Group chat rules (fleet.ts, feed/updates.ts)

Updates come from Status check Verdicts, posted on an Orchestrator's behalf (`orchestratorId`, author = the
Orchestrator's name). A status flip alone posts nothing, and there are no user notes or broadcasts: the Group chat
composer talks to the PA (#12). Its turns stay in the PA chat (`PaMessage.via: 'group-chat'`), not in this table; the
web interleaves them. The one post the user writes is `message`: an `@name` Message sent straight to one Orchestrator's
Lead agent through `POST /orchestrators/:id/message`, logged as `role: 'you'`.

| Trigger | Post kind | Notes |
|---|---|---|
| Verdict enters Needs-you | `needs-you` | Once per entry, not again while it stays. Text says why: the fact, or Laya's confidence. `detail` is the Lead agent's blocked pane tail, or its last message, up to 1200 chars. |
| Verdict enters Run-done | `run-done` | Once per entry. |
| Progressing and the tab label changed since the previous Status check | `progress` | `before → **after**`. Carries fleet labels such as `[w3/4 dispatch 8/10]`. |
| Stalled | — | Nothing posted by Fleet HQ. Wakes the PA, unprompted, at most once per Orchestrator per hour; any Revive request it sends is announced by its tool as a `pa-action` post. |
| Resting | — | Nothing. |
| new `pr-link` in transcript | `pr` | Attributed to the Orchestrator of the pane that opened it. |

The first Status check of each Orchestrator that was in the first herdr snapshot is a baseline and never posts,
so a restart doesn't repost Verdicts that were already true. An Orchestrator that appears later posts on its first
check. A Verdict correction re-sends the same check and never posts. For Needs-you and Run-done the PA writes the text (#13): `Fleet.postUpdate` calls `Pa.wake(label, prompt, ws, ifIdle = true)` and waits up to `UPDATE_TEXT_TIMEOUT_MS`. The template from `updateFor` posts instead when the PA can't run, is busy with another turn, fails, or is late; a late reply still shows in the PA chat. Each Verdict-woken turn shows in the PA chat as a system line naming the Orchestrator and its Verdict, and its reply is tagged unprompted. The PA registers itself with `Fleet.attachPa()` on construction.

Cost: PA wakes happen only on Needs-you / Run-done entry (never while a Verdict stays) and on Stalled at most hourly, never on every 5-minute check. For a Workspace with N Orchestrators the Stalled wakes are at most N an hour. An entry needs a different Verdict on the check before, so one Orchestrator can at most enter Needs-you or Run-done on every check (12 an hour, only if it flips between them every 5 minutes; a real one enters a handful of times a day). Update wakes start only while the PA is idle, so they never queue up. With 25 Orchestrators the hard worst case is 25 Stalled wakes plus 300 Update wakes an hour, and the idle-only rule caps the Update wakes further to however many turns fit back to back.

## API

All routes are under `/api`, and every write needs `X-Fleet-HQ: 1`.

| Method | Path | Does |
|---|---|---|
| GET | `/state` | Current `FleetState`. |
| GET | `/events` | SSE stream of `ServerEvent`s. The first event is `state`. |
| GET | `/agents/:paneId/content` | A `ChannelContent`: transcript for claude, terminal text otherwise. |
| GET | `/agents/:paneId/screen?lines=` | Raw `pane.read` (recent_unwrapped). |
| GET | `/agents/:paneId/prompt` | `PanePrompt`: the choice a blocked agent's screen is waiting on, parsed through acpx (`prompts/parse.ts`). `parsing` until the model answers (poll it), then `ready` or `failed`. An agent that isn't blocked gets `ready` with `prompt: null`. |
| POST | `/agents/:paneId/prompt` `{text}` | `agent.prompt` (no wait). |
| POST | `/agents/:paneId/keys` `{keys[]}` | `agent.send_keys`, allow-listed keys only. |
| POST | `/agents/:paneId/focus` | Focuses the pane in the herdr TUI. |
| POST | `/workspaces/refresh` | The web app opened: `refreshAll` every Workspace (sync with its remote, re-profile what moved), throttled per root. |
| GET | `/workspaces/:id/logo` | The Workspace's logo (`workspaces/logos.ts`): the 256 px PNG, or `?original=1` the file as found, from `<dataDir>/logos/` with a sandboxing CSP (a repo's SVG is untrusted). 404 without one. On the phone's LAN allowlist. |
| POST | `/workspaces/:id/logo/refetch` | "Refetch logo": runs the logo run again now. 202; 404 for an unknown Workspace; 400 without a repo folder. Localhost only. |
| GET | `/workspaces/:id/feed?before=` | Group chat page, oldest first. `:id` is the herdr workspace id. |
| GET | `/pa` | `PaChat`: the PA's status and its whole chat. |
| POST | `/pa/messages` `{text, workspaceId?, via?}` | Queues a PA turn and returns the stored user `PaMessage`. The reply streams over SSE. `via: 'group-chat'` marks a turn typed in that Workspace's Group chat (#12). Turns queue while the PA is busy; none is dropped. |
| POST | `/workspaces/:id/tabs` `{kind, prompt, images?}` | `NewTabResult`: a herdr tab in the Workspace's root, labelled from `prompt` (`tabLabelFrom`), with a `claude` or `codex` agent started in it (~3 s) under a name no other agent has (`freeAgentName`: herdr refuses a taken one), then `prompt` as its first Message with the saved images' paths after it. This route alone takes bodies up to 110 MB (8 images × 10 MB, base64). The tab is closed again if the agent fails to start. |
| GET | `/orchestrators/:id/close-check` | The Close check alone (`CloseCheck`). Closes nothing. |
| POST | `/orchestrators/:id/close` `{force?}` | `CloseResult`. Without `force` the Close check runs and any `warn` finding returns `{closed: false, check}` with the tab left open; otherwise `tab.close`, which ends every agent in the tab. |
| GET | `/sessions/:id/close-preview?summary=1` | `ClosePreview` for the tab close button: active or not, the facts, and the optional AI summary (≤ 3 s). See docs/API.md. |
| POST | `/sessions/:id/close` `{discard?, confirmed?}` | `CloseSessionResult`: `close_session`'s path, plus stopping the agent and its Workers. An unconfirmed close of an active tab returns `{closed: false, preview}`. |
| POST | `/orchestrators/:id/message` `{text}` | A Group chat `@name` Message: `agent.prompt` into the Orchestrator's Lead pane, bypassing the PA, then a `message` post (`role: 'you'`) in its Workspace's Group chat. 404 for an unknown tab id. |
| POST | `/pa/cancel` | `acpx <agent> cancel` for the in-flight turn. |
| POST | `/orchestrators/:id/verdict/correction` `{checkId, verdict}` | Records the Verdict chip's "wrong" and returns the updated `Verdict`. 400 on a bad body, 409 when that check has been replaced. |
| PUT | `/pa/settings` `{agent, model}` | Saves the `PaSettings` and returns the new `PaStatus`. 400 on a bad body, 409 while a turn is running or queued. |
| GET | `/pa/tools/agents?workspaceId=` | PA tool `list_agents`: Workspaces, Orchestrators (status, needs-you, Verdict, Spawn count) and their agents. |
| GET | `/pa/tools/pane?paneId=\|orchestrator=&lines=` | PA tool `read_pane`: any pane's screen (10–500 lines), or an Orchestrator's Lead agent's. |
| POST | `/pa/tools/message` `{orchestrator, text, agent?}` | PA tool `send_message`: a Message to the Lead agent or `@agent`. Posts a `pa-action`. |
| POST | `/pa/tools/revive` `{orchestrator}` | PA tool `send_revive_request`: `REVIVE_REQUEST` to the Lead agent. 409 while it is blocked. Posts a `pa-action`. |
| POST | `/pa/tools/update` `{orchestrator, kind, text, detail?}` | PA tool `post_update`: an Update (`progress`, `needs-you`, `run-done`) on the Orchestrator's behalf. |

## Status checks (triage/)

Terms follow `CONTEXT.md`; the decision is recorded in `docs/adr/0002`.

- **Laya is on by default.** It loads on the first pass (~7 s, ~2 GB RAM) and stays warm; each check is ~200 ms.
  The first pass runs 20 s after boot. A pass never overlaps the previous one.
- **Facts overrule Laya**, in this order: `needsYou` → Needs-you; a terminal tab tag → Run-done; then Laya's
  "asking you" answer (≥ 0.6, nobody working) → Needs-you; otherwise Laya's best Verdict among those the facts
  leave open. No active Fleet run rules out Stalled and Run-done; a running tag rules out Run-done; movement in
  the last 30 minutes or a working agent rules out Stalled; an active run or a working agent rules out Resting;
  30 quiet minutes with nobody working rules out Progressing. `source` is `fact` whenever a fact changed Laya's answer.
- Laya is always asked when it can run, even when a fact decides, so its raw answer is logged for measurement.
- **Laya unavailable** (missing weights, < 6 GB total RAM, load error): `state.laya.problem` says why and where the
  weights go, and `factsOnly()` decides. It is retried on the next pass.
- **Activity**: `lastMoved()` is the latest of the activity clock and the agents' transcript writes; when both are
  unknown it counts from server start.

## PA (pa/)

- **Memory is one named acpx session**, `fleet-hq-pa-<agent>` (or `fleet-hq-pa-<agent>-<model>` with a model
  override), whose cwd is `<dataDir>/pa/home`. acpx scopes sessions per agent and per cwd, so this home must never
  be a repo. The session outlives server restarts; switching agent or model uses a different session name, so the
  PA's memory starts fresh. The web settings warn about this before saving.
- **Harness and model** come from `<dataDir>/pa/settings.json` (`PaSettings`). `agent: null` means automatic:
  Claude Code when it is installed, otherwise Codex. `model: null` means no `--model` flag. A repo's `.fleet`
  recipe is never read.
- acpx's queue owner (the live harness) stays up for `TTL_SECONDS` after a turn, then exits; the next turn
  reloads the session.
- Every turn runs with `--approve-all` and `--mcp-config <dataDir>/pa/mcp.json` (before #11: `--deny-all`, no tools).
  The PA uses Fleet HQ's tools first and its raw shell / the herdr CLI as the fallback, trusted and logged rather
  than gated (docs/adr/0003). Each `execute` tool call is posted to the Group chat as `pa-command`, tagged with the
  turn's origin: in the Workspaces its command names by herdr id, else the one you asked from, else every Workspace.
- **Standing instructions** (`STANDING_INSTRUCTIONS`) are part of the system prompt and are shown in the PA settings
  (`PaStatus.standingInstructions`). They are instructions, not enforcement.
- Each turn's prefix says whether it is prompted or unprompted. Everything typed is prompted; #13's Verdict-woken turns
  pass `unprompted`.
- acpx fingerprints the MCP config: a queue owner still alive with a different one refuses prompts until it idles out,
  and the PA says so in plain words.
- The chat shown in the UI (`chat.jsonl`) is Fleet HQ's own log, separate from the acpx session history.
  A user message is appended when sent; a reply when it finishes, so a reply cut off by a restart is lost from the log.

## Tests

`npm test` (root) runs each workspace's `test` script. The server's is `node --test "src/**/*.test.ts"` on Node's built-in
runner with type stripping, so there are no dependencies. Test files sit next to their module (`src/rich-ui/*.test.ts`) and
are typechecked by `npm run lint` along with the rest of `src`.

## Conventions

- Put new herdr calls in `herdr/client.ts` as typed helpers. Don't call `request()` from routes.
- Tests: `npm test` runs `node --test` over `src/**/*.test.ts`. Keep tested logic pure (no `store/db.ts` import), or set
  `SHEPHRD_DATA_DIR` to a temp folder before importing the module dynamically (see `close-git.test.ts`).
- Types that cross the wire belong in `packages/shared`.
- Tests are `*.test.ts` next to the code, on `node:test` + `node:assert` (no test dependency). Run `npm test`. The script sets
  `SHEPHRD_DATA_DIR` to a temp dir because `store/db.ts` opens `<dataDir>/shephrd.db` at import time; never run a test
  file without it. `Fleet.scheduled` (set by the reminders routes) fills `Workspace.scheduled` on every snapshot.
- Support for another agent's transcripts (codex, opencode) goes in `src/transcripts/<kind>.ts`
  behind the same `refresh()` / `messages` shape, wired into `Fleet.trackerFor`.
