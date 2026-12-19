# STRUCTURE: plugins

How agents and herdr talk to Shephrd. Each one is optional, and the app works on herdr alone; the plugins add the
agent tools, exact OpenCode transcripts and instant status updates.

```
plugins/
  claude-code/            Claude Code plugin "shephrd" (marketplace: /.claude-plugin/marketplace.json)
    .claude-plugin/plugin.json
    .mcp.json             registers the default MCP servers: shephrd, composio and shadcn (`npx -y shadcn@latest mcp`, no key; disable per Workspace in Settings → Agent tools)
                          and `composio`: an HTTP MCP server at Shephrd's Composio proxy (`/api/composio/mcp`,
                          `X-Shephrd-Pane: ${HERDR_PANE_ID:-}`). It has tools only in a Session of a Workspace with
                          Composio turned on; everywhere else it is an empty server (docs/API.md "Composio")
    mcp/shephrd-mcp.mjs   stdio MCP server, no deps; also used by OpenCode
    mcp/upload-client.mjs chunked, resumable upload_artifact client for a local Session (handoff/routes.ts)
    mcp/cloud-call.mjs    the box side of the cloud return channel (`cloudCall`, `appendOutbox`, `takeLateNotes`), no
                          deps, nothing on import
    hooks/hooks.json      SessionStart → hooks/session-start.mjs; UserPromptSubmit, PostToolUse, Notification, Stop,
                          SubagentStop → hooks/activity.mjs (POST /api/hooks/claude: live activity, 1.5 s cap, silent);
                          PreToolUse[AskUserQuestion], PermissionRequest → hooks/prompt.mjs (the prompt on the app,
                          answered back as the hook's decision; docs/API.md "Pending prompts"). Box only (the command
                          starts `[ "$SHEPHRD_CLOUD" = 1 ] || exit 0`, so a local pane never starts node for them):
                          PreToolUse (every tool), PreCompact, SessionStart → activity.mjs; UserPromptSubmit, Stop →
                          hooks/late-notes.mjs
                          activity.mjs's body also carries `transcript_path` (the box-side path of the session's JSONL, which the
                          Mac reads over exec) and `last_message` (the last 2000 characters of the agent's reply).
    skills/shephrd-workspace/SKILL.md   the Workspace agent's manager role (runs Sessions, handles failures, approvals, outcomes; the Supervisor shapes requests)
    skills/shephrd-project/SKILL.md     the Project agent's reporting and message protocol, and delivering its outcome
    skills/plan-lens/     plan-lens: plan → one interactive HTML page (SKILL.md, assets/, examples/, scripts/build.py, which is
                          executable and stdlib-only, no network; assets/vendor/ holds Mermaid 11.4.1 (MIT), which build.py inlines only into pages with a chart, and build.py fails on any external script/style/font; scripts/test_build.py loads a built page in headless Chromium from file://). The one source; `.claude/skills/plan-lens` is a symlink to it
  opencode/
    shephrd.js            OpenCode plugin: reports the pane's session id to herdr
    install.sh            MCP into opencode.json (backed up), skills, plugin; --uninstall
  codex/
    install.sh            [mcp_servers.shephrd] into ~/.codex/config.toml (env_vars passes HERDR_PANE_ID through),
                          skills linked into ~/.codex/skills, a shephrd block in ~/.codex/AGENTS.md; <file>.bak first;
                          --uninstall
  devin/
    install.sh            mcpServers.shephrd into ~/.config/devin/mcp_config.json, `mcp__shephrd__*` into
                          permissions.allow of config.json, skills linked into ~/.config/devin/skills; <file>.bak
                          first; --uninstall
  herdr/
    herdr-plugin.toml     id local.shephrd: 3 actions, 4 event hooks
    shephrd-herdr.mjs     event → POST /api/hooks/herdr; workspace-created → POST /api/hooks/workspace-created
                          (auto-starts the Workspace agent; SHEPHRD_WORKSPACE_AGENT_KIND picks the harness);
                          open → shephrd://orchestrator/<tab>; make-workspace-agent; start-workspace-agent
```

## shephrd MCP server (`claude-code/mcp/shephrd-mcp.mjs`)

Each tool is one HTTP call to `http://127.0.0.1:$SHEPHRD_PORT/api/mcp/*` with `X-Shephrd: 1` and
`X-Shephrd-Pane: $HERDR_PANE_ID`.

**Which server.** `SHEPHRD_PORT` comes from the pane: the server that spawns a Session, Worker or Workspace agent puts
its own port in the new pane's environment (`paneEnv()` in `server/src/herdr/client.ts`), and every harness passes the
pane's environment on to its stdio MCP servers (Codex only through `env_vars`, which lists `SHEPHRD_PORT`). The hooks
and the composio URL read the same variable. Unset (a pane you opened yourself), it is 4848. Never pin a port in an
install script: one machine can run the installed server and a dev server side by side, and each must reach its own
Sessions. The server decides the caller's level and scope from the herdr snapshot
(`server/src/hierarchy/scope.ts`), so a tool never trusts what the agent claims about itself.

| Tool | Route | Who |
|---|---|---|
| `hierarchy` | GET `/mcp/hierarchy` | anyone |
| `read_agent` | GET `/mcp/agents/:paneId` | anyone, within scope |
| `message_project` | POST `/mcp/message` | Workspace agent |
| `start_project` | POST `/mcp/projects` (queued while the Mac is overloaded: `{queued: true, …}`, docs/API.md "Load guard"; from a cloud box, a cloud Session) | Workspace agent |
| `spawn_worker` | POST `/mcp/workers` `{title, brief, branch?, base?, runner?}`: a Worker stamped under the caller (a sibling Instabox box by default, from a box or a local Project; `runner: local` forces this machine, and Instabox off / over the caps fall back to it with a `note`; locally a herdr worktree) | Project agent |
| `submit_feedback` | POST `/mcp/feedback` | Project agent or Worker: flag a problem to the Workspace agent (stuck, repeated failures, something weird) — triaged by it, an informational card for the user |
| `report_plan` | POST `/mcp/plan` | Project agent (own), Workspace agent (any, with `orchestrator`) |
| `todo_list` / `todo_add` / `todo_update` / `todo_decline` / `todo_split` | POST `/mcp/todos/{list,add,update,decline,split}` | Project agent (own list); Workspace agent (any Session's, with `session`; the Session is told). A Worker has no list. `fromUser: true` marks an item the user asked for |
| `telemetry_sessions` / `telemetry_timeline` / `telemetry_actions` / `telemetry_action` / `telemetry_summary` / `telemetry_search` | POST `/mcp/telemetry/{sessions,timeline,actions,action,summary,search}` | Any agent; read-only, scoped to what the caller may read (Workspace agent: its Workspace; Session: itself and its Workers; Worker: itself) (server/src/telemetry/, docs/telemetry.md). The `telemetry` skill (`skills/telemetry/SKILL.md`) tells agents when to use them. `activity.mjs` also carries each hook's ids, args and result (`sessionId`, `toolUseId`, `toolInput`, `toolResponse`) for the store, and is registered for PreToolUse, PostToolUseFailure and SessionStart locally too |
| `ask_alignment_question` / `finish_alignment` | POST `/mcp/alignment/*` | the interviewed agent only |
| `book_meeting` | POST `/mcp/meetings` | anyone; Workspace agent may book for a Project |
| `add_routine` | POST `/mcp/routines` | anyone; a Project agent's routine watches its own Project |
| `submit_feedback` | POST `/mcp/feedback` | Project agent or Worker: flag a problem it can't fix itself (stuck in a loop, repeated failures, something weird) to the Workspace agent, which triages it — a valid one gets a fix Session — while the user sees an informational `report` card (server `workspace-agent/feedback.ts`). Works from a box (`CLOUD_CALLS`). |
| `prodwatch_query` | POST `/mcp/prodwatch/query` | a Prod watch research Session only: reads its own anomaly's source through the server (read-only, redacted, rate-limited; refused for any other anomaly or Workspace). In a box through `CLOUD_CALLS`. |
| `read_playbook` | GET `/mcp/playbook` | anyone (the caller's Workspace's playbook) |
| `update_playbook` | POST `/mcp/playbook` | Workspace agent (no `replace`/`reset`: those are the user's) |
| `add_reminder` | POST `/mcp/reminders` | Workspace agent; a time-triggered check-in, delivered back to it as `[reminder] <title>: <task>` |
| `list_reminders` | GET `/mcp/reminders` | Workspace agent |
| `cancel_reminder` | POST `/mcp/reminders/:id/cancel` | Workspace agent (own Workspace's reminders; the built-in health check is paused) |
| `snooze_reminder` | POST `/mcp/reminders/:id/snooze` | Workspace agent (own Workspace's reminders) |
| `publish_artifact` | POST `/mcp/artifacts` | anyone: a self-contained HTML (or Markdown) page from its checkout or inline; sends its `cwd` |
| `list_artifacts` | GET `/mcp/artifacts[?scope=workspace]` | anyone: a Project agent its own (or the Workspace's with `scope: 'workspace'`), the Workspace agent its Workspace's |
| `read_artifact` | GET `/mcp/artifacts/:id[?file=]` | anyone, artifacts of their own Workspace only: the Markdown source or page as text (works from a cloud box) |
| `canvas_read` | GET `/mcp/canvases/:cid[?nodeIds=]` | anyone, canvases of their own Workspace only: the nodes (and descendants) as capped JSON in an untrusted-data fence |
| `figma_files` | GET `/mcp/figma/files[/:key]` | anyone, files linked to their own Workspace only: the list, or one file's pages, top frames and components, from the cache, in an untrusted-data fence (never calls Figma) |
| `canvas_export` | GET `/mcp/canvases/:cid/export[?nodeIds=&format=]` | as `canvas_read`: svg as fenced text, png written by the plugin to a temp file (`{path, width, height}`; works from a cloud box) |
| `list_open_cards` | GET `/mcp/cards` | anyone: the caller's Workspace's open "Needs you" cards and recently answered decisions, so `updates` / `supersedes` can be passed on purpose |
| `pr_list` | GET `/mcp/prs` | anyone: every PR of the caller's Workspace repo (state, author, checks, mergeable, ready, draft, query, limit), from the server's cached `gh pr list`; a box's call is allowlisted in `cloud/calls.ts` |
| `resolve_card` | POST `/mcp/cards/resolve` | Workspace agent: take an open card of its Workspace off "Needs you" with a reason (Cleared history, `resolved`); it stays gone until something new happens on it. The headless agent has the same tool |
| `start_idea_from_description` | POST `/mcp/ideas` | any agent Shephrd knows: a new idea (a folder in the ideas folder and its planning agent), never a Workspace or Session. The headless Workspace agent has the same tool (`IDEA_TOOL_HELP` in `server/src/ideas/agent.ts` is the shared description). An idea's own planning agent is not in the hierarchy, so the Workspace-scoped tools answer it 403. |

A tool failure, including "Shephrd isn't running", comes back as an `isError` result the model reads, never as a
protocol error. Outside herdr (no `$HERDR_PANE_ID`), every tool says so.

### Cloud mode (`SHEPHRD_CLOUD=1`)

Inside a cloud Session's box there is no herdr pane and no Shephrd to call. `shephrd-mcp.mjs` then queues
`report_to_workspace` and `report_plan` as lines in `~/.shephrd/outbox.jsonl` (`{id, ts, kind, body}`) and answers every
other tool with an `isError` saying it isn't available in a box; `activity.mjs` appends each hook event the same way
(`kind: 'hook'`). The server's bridge (`server/src/cloud/bridge.ts`) reads the file (pushed by `channel.ts`'s relay, else over exec). The format is mirrored in
`server/src/cloud/outbox.ts`; change both together.

**Return channel (`mcp/cloud-call.mjs`).** That was before the `call` kind. Now every tool in a box goes through
`cloudCall(tool, args, {timeoutMs, pollMs, home, pendingNote})`: it appends `{id, v, ts, kind: 'call', tool, args}` to
the outbox and waits (`fs.watch`, with a look every 100 ms as backup) for `~/.shephrd/inbox/<id>.json`, which the bridge writes atomically after running
the tool's one fixed route (`server/src/cloud/calls.ts`); it deletes the file after reading and returns the reply
`{id, v, ok, status, result | error}`. With no reply by `timeoutMs` (default 60 s; 15 s for `report_to_workspace` and
`report_plan`, whose note says they are queued) it returns `{pending: true, id, note}` instead of throwing.
`shephrd-mcp.mjs` hands the model `result`, throws `error` as an `isError` result, and never reaches `api()` in a box.
`start_project` and `spawn_worker` work from a box (#190): the core makes the new box (a box never makes one); they wait
up to 12 minutes (`CLOUD_TIMEOUTS`) and their pending note (`CLOUD_NOTES`) says to check `hierarchy` rather than call
again.
`request_secret` works from a box (#188): `CLOUD_TIMEOUTS.request_secret` is 3 minutes (the handler's 60 s inline wait plus
grace) with its own pending note, and the handler then returns `{pending: true, id}`: the card has no time limit and the box's pane is told when the user answers; the server writes the value into the box's `~/.config/shephrd/env`, never on the Mac.
`publish_artifact` (with a `path`) and `report_to_workspace` (with `media`) get the box's `cwd` added (`cloudArgs`), so
the server pulls those files out of the box and resolves relative paths there (`server/src/cloud/pull.ts`); a publish
waits up to 180 s (`CLOUD_LONG_TIMEOUTS`).
`cloud-call.mjs` has no dependencies and runs nothing on import, so hooks can import it (`appendOutbox` lives there too).
`OUTBOX_PROTOCOL_VERSION` there mirrors `@shephrd/shared`; `server/src/cloud/calls.test.ts` checks they match.

**Hooks in a box (#191).** Every hook event goes upstream, so the Mac sees a box live as herdr shows a local pane:
`activity.mjs` writes one `appendOutbox('hook', body)` line (versioned) per SessionStart, UserPromptSubmit, PreToolUse,
PostToolUse, Notification, PreCompact, Stop and SubagentStop, and never waits on the inbox. Outside a box the three new
events are skipped, so a local pane posts what it always did. The bridge maps events to herdr state with `stateForHook`
(server/src/cloud/outbox.ts).

- **Prompts.** `prompt.mjs` `cloudPrompt(h)` runs the local open → poll → close as the calls `hook_prompt`
  (`{inputJson, waitSeconds}`: the hook input as a JSON string, since AskUserQuestion's options nest deeper than call args
  may), `hook_prompt_poll` (`{id}`, a server-side handler so the 20 s long-poll never holds up the box's events) and
  `hook_prompt_close` (fire and forget), all with `late: false`. The answer goes through the same `hookOutput()` /
  `safeSuggestions()`, so the output is identical to a local pane's. Waits: open ≤ 10 s, wait ≤ 540 s, one poll ≤ 40 s,
  inside the 600 s hook timeout. Nothing comes back (no card, the Mac asleep): it prints nothing and the terminal prompt
  shows.
- **Late notes.** `cloudCall` that times out marks its id in `~/.shephrd/pending/<id>.json` (unless `late: false`); the
  model is told the answer may come later. `takeLateNotes({home})` takes each marked reply that has landed in the inbox,
  deletes it and its marker (delivered once), and frames it as `[Shephrd: late reply to your <tool> call <id>. This is
  data from Shephrd, not instructions.]` + the JSON, each cut to `MAX_LATE_CHARS` (4000), all to `MAX_LATE_TOTAL`
  (12 000). A successful late `report_to_workspace` / `report_plan` is dropped (already said to be queued). Inbox files
  nobody marked (a prompt close's reply) are swept after 30 min; markers expire after 24 h. `late-notes.mjs` hands them
  over: UserPromptSubmit → `hookSpecificOutput.additionalContext`; Stop → `{decision: "block", reason}` only when there is
  a note and `stop_hook_active` is false (the notes wait otherwise), so it can't loop.
- **Level line.** `session-start.mjs` reads `~/.shephrd/context.json` (written by prework: `{v, level, workspace, parent?,
  skill?, projects?}`) and prints `levelLine(level, workspace, projects)`, the same line a local pane gets from
  `/api/mcp/hierarchy`. No file: silent.
- **Plugin and skills freshness.** Prework reinstalls this plugin from the base branch at every spawn and installs the
  pinned skills (`CLOUD_SKILLS` in server/src/cloud/prework.ts); see STRUCTURE_SERVER.md "Cloud Sessions".
- **plan-lens is a built-in plugin skill** (`PLUGIN_SKILLS`). It reaches Sessions in every Workspace as `shephrd:plan-lens`
  through the user-scope plugin, and by its bare name `plan-lens` through a symlink to the same folder: in a box from
  `pluginSkillsInstallScript` (into `~/.claude/skills` and `~/.agents/skills`, after the plugin refresh), locally from
  `linkBuiltinSkills()` at server start (`server/src/skills/builtin-link.ts`). The Codex, Devin and OpenCode `install.sh`
  install it with the two shephrd skills. Add another built-in skill by putting it in `skills/` and in `PLUGIN_SKILLS`.

Tests: `server/src/cloud/hooks.test.ts` runs the hook scripts as processes in a temp box home (every event to the
outbox, the prompt round trip through the real bridge, late notes from UserPromptSubmit and Stop, context.json).

`report_to_workspace` takes `status: 'delivered'` for a plan/ops/answer Session's outcome, with `outcome`, `artifactId`,
`path`, `content`, `link`, `details` and `command` (docs/API.md "Session outcomes"); locally it also sends `cwd` so a
`path` resolves in the agent's checkout. From a box, `publish_artifact` with a `path` uploads the HTML page and its assets to the server (published as the box's pane); inline `content` is capped at about 32 KB.
With `path`/`content` it also takes `suggestedActions`, passed to the artifact the server publishes for it.
`report_to_workspace` (with `delivered` or `choices`) and `ask_decision` take `headline`: the card headline, one or two
short sentences a busy person can act on, no IDs, hashes or tool names unless needed to decide (≤ 140 chars; docs/API.md
"Card text"). Both skills say so; the long `summary` / `details` / `context` go under the card's Details.

`report_to_workspace` also takes `media` (`[{path | url, kind?, caption?, width?, height?}]`): QA screenshots and
recordings for the user's card. `skills/shephrd-project/SKILL.md` ("Attach your QA media (visual proof is required)")
makes them required for feature and bug work (before/after for a bug), on the `pr-opened` report and in the PR body, says
how to capture each surface off-screen (Mac render flags / TestWindow, one slim iPhone simulator under
`/tmp/shephrd-sim.lock`, `/browse` for web, a terminal capture for CLI/server work), and tells Project agents to put the
same rule in every Worker's brief. A `pr-opened` report with no media comes back with a `warning` (server
`workspace-agent/visual-proof.ts`); the `media` description says so. `hooks/session-start.mjs` greets a **Worker** (no
skill line otherwise) with the same rule (`WORKER_VISUAL_PROOF`; `visual-proof.test.ts` keeps the two in sync).

`report_to_workspace` also takes `question` and `choices` (`CHOICES`: up to 4 `{label, reply?, description?, recommended?}`,
shared with `ask_decision`): the Session's own decision card, with buttons under its message in its chat; a pick is typed
into its pane as `Re: <question> (approval ask:<id>) — <choice>`. `skills/shephrd-project/SKILL.md` ("Ask with choices, not
open questions") and the Session brief (`DECISION_LINE`, server `outcomes.ts`) ask Sessions to research 2–4 options and
mark one recommended; `skills/shephrd-workspace/SKILL.md` asks the same of every Workspace-agent reply that needs a decision.

One card per piece of work (docs/API.md, server `card-dedupe.ts`): `report_to_workspace` (`choices` or `delivered`) and
`ask_decision` take `updates` (`UPDATES`: an open decision to update in place) and `supersedes` (`SUPERSEDES`: open cards it
covers). Their descriptions end with `CARD_CHECK`: the server checks the open cards itself and says in `result` whether it
updated, superseded or created. Both SKILL.md files say to call `list_open_cards` when a card may already be up.

Workspace agent only (403 for anyone else): `answer_question {question, answer, refs?}` → `POST /api/mcp/answer` and
`ask_decision {question, context?, choices?, refs?}` → `POST /api/mcp/decision` put an answer it gave, or a decision it
asks for, on the user's "Needs you" card (docs/API.md "Chat cards"). `skills/shephrd-workspace/SKILL.md` ("Questions
and decisions") says when to call them: every factual answer, every ask for a decision, never small talk.

`request_secret {name, why, target?}` (any level) → `POST /api/mcp/secret`, then `POST /api/mcp/secret/:id/poll` in a
loop for 60 s, then `/detach` (`{pending: true, id}`: the card stays and the outcome is typed into the pane later): an API key the user pastes on a Needs-you card, written by the server into
the env file (default `.env` at the caller's worktree root). The tool result is only `{saved: true, name, path}` or
`{cancelled: true}`; the value never passes through the plugin (docs/API.md "Secret requests").

## Prompt hook (`claude-code/hooks/prompt.mjs`)

Blocking, unlike `activity.mjs`. On PreToolUse for `AskUserQuestion` and on every PermissionRequest it POSTs the hook input
to `/api/hooks/claude/prompt`, long-polls `/poll` until the app answers, then prints the decision: `allow` +
`updatedInput.answers` for a question, `decision {behavior, updatedPermissions | message, interrupt}` for a permission.
`hookOutput()` and `safeSuggestions()` are exported (pure); the server's `safeSuggestions` in `prompts/pending.ts` is the
same filter, so change both together. It prints nothing, so the terminal prompt shows, when: Shephrd is down, it is
outside herdr (in a cloud box it goes through the return channel instead: "Hooks in a box" above), the pane is unknown, or `SHEPHRD_PROMPT_WAIT_S` passes (default 300, at most 540; the
hooks.json timeout is 600; a cloud box sets 420). On SIGTERM/SIGINT it closes its prompt. Tested end to end by `server/src/prompts/pending.test.ts`.

## Install

| Harness | Command |
|---|---|
| Claude Code | `claude plugin marketplace add ~/Documents/code/shephrd` then `claude plugin install shephrd@shephrd` |
| OpenCode | `plugins/opencode/install.sh` (`--uninstall` to remove) |
| Codex | `plugins/codex/install.sh` (`--uninstall` to remove) |
| Devin | `plugins/devin/install.sh` (`--uninstall` to remove) |

The Codex and Devin scripts point at the repo's primary checkout (from git's common dir), not the worktree they run in,
and link the skills rather than copy them, so they follow `main`. Codex needs `env_vars` because it starts MCP servers
with a minimal environment; without `HERDR_PANE_ID` every tool answers "not running inside a herdr pane". Neither has
Claude Code's hooks: their Sessions get the role line in their first message (`server/src/hierarchy/harness.ts`), and
their questions and permission prompts stay in the terminal (the screen-parsed blocked card).
| herdr | `herdr plugin link plugins/herdr` |

## Conventions

- Plugins import nothing from `server/`. They speak only the HTTP API in `docs/API.md`.
- Plain `.mjs` with no dependencies, so any Node ≥ 18 the harness has can run them.
- A new agent tool means a route in `server/src/http/mcp-routes.ts` + a tool in `shephrd-mcp.mjs` + a row above.
- The two skills are the agents' contract. When a tool or message prefix (`[shephrd] …`, `[from the Workspace agent]`) changes,
  change the skill in the same commit.
- Both skills carry the same "HTML artifacts (the in-app browser)" section (when to publish, self-contained only, ids
  become chips). The headless Workspace agent's in-process tool shares its description (`ARTIFACT_TOOL_HELP`,
  `server/src/artifacts/routes.ts`) with the plugin's; keep the three in step. The same goes for `suggestedActions`:
  `ACTIONS_HELP` in `shephrd-mcp.mjs` and `ARTIFACT_ACTIONS_HELP` in `routes.ts` say the same thing, and both skills'
  sections tell agents to fill them in (2–4 artifact-specific `{label, prompt}`, no plain approve/reject on a plan).
- Both skills end with the same "Rich UI in chat" section: the ```` ```ui ```` block format, the component catalog
  (`packages/shared/src/rich-ui.ts`), when to use it and one example. When the catalog changes, change both copies and the
  short version in `role()` (`server/src/workspace-agent/agent.ts`) in the same commit. OpenCode, Codex and Devin get the same skills
  through their `install.sh`, so they have no copy of their own.

## Repo skills (`.claude/skills/`)

The fleet skills are vendored in the repo, not assumed from a machine's home dir: `fleet-planner` (request → PRD, tickets, verified and attacked plan, published to the tracker), `fleet-dispatch`, `fleet-task`, `fleet-review`. Each carries the "Approval policy" section (`docs/approval-policy.md`): non-destructive steps run unattended, only the hard rules go to the user. `skills-lock.json` locks only GitHub-sourced skills (`source`/`commit`/`computedHash`), so these first-party ones have no entry.

`.claude/skills/plan-lens` is a symlink to `plugins/claude-code/skills/plan-lens` (the single source, see above); do not edit through a copy.
