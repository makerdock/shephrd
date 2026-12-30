# Shephrd HTTP API

The server (`server/`) listens on `http://127.0.0.1:4848` (override with `SHEPHRD_PORT`). Every route is under
`/api`. Every write (anything that isn't GET/HEAD) must send the header `X-Shephrd: 1`. Requests whose `Host` isn't
loopback are refused. Wire types live in `packages/shared/src` (`index.ts`, `shephrd.ts`). Every timestamp is ms epoch.
A phone reaches a small allowlist of these routes through a separate, opt-in listener: see "Phone access (LAN)" at the end.

## Live state

| Method | Path | Returns |
|---|---|---|
| GET | `/state` | `FleetState`. `herdrConnected` is whether herdr's event stream is up; `herdrStart` (`HerdrStart \| null`) is set while the server starts herdr itself because none answered (`starting`), or after that failed (`failed`, with `message`), and null otherwise (`server/src/herdr/autostart.ts`). `workspaces[]` → `orchestrators[]`; each Orchestrator has `level` (`workspace` / `project`), `plan`, `agents[]` (lead first), `spawned[]` (Workers). Every `Agent`, `SpawnedAgent` and `Orchestrator` carries `harness` (`HarnessId`: `claude`, `codex`, `opencode`, `devin`, `eve`, another herdr kind as is, or `unknown`), the harness the apps draw as a mark beside its name; `Orchestrator.harness` is its Lead's. Unlike `kind` it is set from the moment Shephrd starts the agent: every launch (`startAgent`) first stamps `shephrd_harness=<kind>` on the pane, and the server reads, in order, herdr's detected kind, that stamp, herdr's `agent_session.agent`, then `unknown`. For an agent pane nobody stamped that herdr hasn't recognised, the server reads its foreground process once (`pane.process_info`, `server/src/herdr/harness-detect.ts`) and stamps it when it is a known harness CLI. `Workspace.workspaceAgent.harness` (`OrchestratorHarness`) is the harness the Workspace agent runs on (the one it started on, else the one it will start on). Swift reads all of them as optional strings (absent from an older server: fall back to `kind`). `Workspace.workspaceAgentId` points at the Workspace agent's Orchestrator. Each Workspace carries `scheduled: ScheduledItems` (its active reminders and routines, see "Automations" below; always present, empty by default), so the app gets it live with every `state` event. A Workspace with a repo folder also carries `logo?: WorkspaceLogo` (see `/workspaces/:id/logo`). |
| GET | `/server` | `ServerInfo` `{id, name, hostname, os, version, herdrVersion, api}`: which server this is, so a client holding several connections tells them apart. `id` is a random UUID made once in `<dataDir>/server-id` (0600): stable across restarts and IP changes. `name` = `SHEPHRD_SERVER_NAME`, else the hostname. `os` = `process.platform` (`darwin`, `linux`). `version` = the root `package.json` version plus semver build metadata from git, `0.1.0+1312.abc1234` (commit count of HEAD, short SHA): every update raises the count, a restart of one commit keeps it; a tarball or shallow clone reports the plain `0.1.0`. Read once at startup (an update restarts the server) and logged there; the apps show the string as is. `herdrVersion` = `herdr --version` (asked once at startup in the background, 3 s timeout, cached; the first request waits for it at most that long), null without herdr. `api` = `{level, minApp}`, what it works with ("API level" below; absent before it). Also on the LAN (both scopes), and in `LanPairResponse.server`. Code: `server/src/server-info.ts`. |
| GET | `/audit` | Coverage: `{ok, herdr, shown, missing[{paneId, reason}], notes[], transcripts{paneId: ok\|pending\|missing\|terminal}}`; every herdr agent placed or explained. |
| GET | `/events` | Server-Sent Events, one JSON `ServerEvent` per `data:` line. First event is `state`. Types used by the Mac app: `state`, `state-patch`, `messages`, `feed`, `plan`, `meetings`, `alignment`. `playbook` `{workspaceId}` follows every playbook change (re-fetch `GET /playbook`). `standups` `{workspaceId, standups}` replaces one Workspace's standup card after a rewrite (`standups` holds that one card, or is empty when the Workspace has nothing to report). `slack-summary` `{summary: SlackSummary}` replaces the Overview's Slack card when a read starts (`refreshing: true`) or finishes (see "Slack summary"). `action-items` `{summary: ActionItemsSummary}` does the same for the Action items card (see "Action items"); it is not sent to a phone-scope device. `notify` `{notification: AttentionNotification}` is sent once per new Needs-you card (see "Needs-you notifications"). `state-patch` `{workspaces: WorkspacePatch[], updatedAt}`: only Workspaces' fields changed (same Workspaces, same order, same herdr and Laya fields), so each `WorkspacePatch` `{id, …fields}` carries just its top-level fields that changed, replaced whole (`null` = the field went away, absent = unchanged); apply it to the last `state`. Anything else changing sends a whole `state`, and so does the first change after 5 minutes, as a resync point (`server/src/state-patch.ts`). `messages` carries only messages that are new or changed since the last event (a message's `ack` changing re-sends it), never the whole thread again. **Streaming replies:** the Workspace agent's reply (Claude driver) is sent as it is written: the same message, its `text` growing, at most every 150 ms and once more when each text block ends, under the id `stream:<API message id>:<n>`; the finished message from the transcript then arrives under that same id and replaces it (so upsert by id, as both apps do). Session/Project and idea chats (interactive Claude Code in herdr) arrive a finished text block at a time. **eve driver:** its event stream is read as it arrives (`chatChanged` from `eve-backend.ts`, coalesced to one read per 150 ms by `workspace-agent/live-pulse.ts`), so its text grows and its tool steps appear and settle live, under the ids the 1.5 s poll uses (`eve:<partId>`, `tool:eve:<callId>`). A reply that is still arriving carries `streaming: true` (`ChatMessage.streaming`, Claude `stream:` drafts and eve parts alike); the finished message has no flag, and both apps draw a caret after a flagged one. acpx drivers (Codex, Devin) send a finished reply at a time. Code: `server/src/workspace-agent/live-text.ts`, `server/src/transcripts/streamed.ts`. |

## Agents (any level: Workspace agent, Project agent, Worker)

| Method | Path | Does |
|---|---|---|
| GET | `/agents/:paneId/content` | `ChannelContent` for a Lead/Co-located agent, or for a Worker pane: `{mode:'transcript', sessionId, messages}` (Claude Code JSONL, Codex rollout JSONL, OpenCode DB, Devin DB) or `{mode:'terminal', text}`. A pane that left the fleet (a finished Session) is still served: `{mode:'transcript', offline:true, messages}` from the harness file, else (and for a cloud Session, whose chat is its box's transcript while the box runs) from the bounded copy Shephrd persisted in its data dir (`transcripts/`, newest 400 messages, 30 days); the app shows an offline note above it. With nothing recoverable, or a cloud Session whose mirror is down with nothing read from its box and no screen kept (`cloud.chat.reason` says why, and the apps show that), it is `{mode:'terminal', text:'', offline:true}`; never a 404 for a pane Shephrd read before. Paged with `?limit=<n>&before=<message id>` (max 500): the newest `n` messages before `before` (the newest overall without it), oldest first, plus `page: TranscriptPage` `{cursor, hasMore}`; `cursor` (the page's oldest message id) is `before` for the page before it. Without `limit`, the whole transcript as before. The apps open a chat at its newest page and load older ones as you scroll up (`server/src/transcripts/page.ts`). |
| GET | `/stats/transcripts` | `TranscriptStats`, read-only: since the server started, transcript polls (`unchanged` = a `stat` only), bytes parsed and trackers made; screen reads (`pane.read`) sent, served from the cache and joined; and every fallback to a screen read, by `FallbackReason` and per pane (`fallbacks.expected` = the by-design ones, a cloud mirror pane) (reason, the session herdr bound, cwd, count). The same summary is logged every 5 minutes. Code: `server/src/transcripts/stats.ts`. |
| GET | `/agents/:paneId/screen?lines=` | Raw terminal text. |
| GET | `/agents/:paneId/prompt` | `PanePrompt` for a blocked agent (poll while `parsing`). |
| POST | `/agents/:paneId/prompt` `{text}` | Types `text` into the agent and presses Enter. → `{ok, delivery}`: `picked_up` (herdr saw a local agent start working, or a box's transcript has it), `queued` (the agent was mid-turn) or `unconfirmed` (submitted, not seen picked up within 8 s: don't resend blindly). An error `prompt_uncertain` means herdr didn't answer after the request went out: it may have been typed. A local agent still launching (its first turn, up to 60 s; herdr refuses it) is retried for 10 s (`send_to_session`, `message_project`: 65 s), then `agent_starting`. A cloud Session's mirror pane: into its box, confirmed ("Cloud Sessions" → Prompts; errors carry `code` `box_unreachable`, `box_no_agent`, `box_unconfirmed` or `agent_blocked`). |
| POST | `/agents/:paneId/prompt/answer` `{optionIndex, expect}` or `{text, expect}` | Answers a blocked agent's prompt the ovis way: finds the options on screen, presses ↑/↓ to the chosen one, Enter (never types the option's number; many menus aren't numbered). `text` only when `prompt.freeText`. 409 when the prompt on screen is no longer `expect`. A cloud Session's pane (Lead or Worker) is read and answered **in its box** ("Cloud Sessions" → Prompts in the terminal), whether or not its mirror tab is attached, and never by typing into the tab. There `expect` is required whenever the prompt has a question (409 "look again" without it), and the answer is 409 only when the box can't be reached, Claude Code isn't running in it, or its screen changed before the keys (nothing is typed then). `{optionIndex: 0}` is always the prompt's first option: Reconnect is `/reconnect` only. |
| POST | `/agents/:paneId/keys` `{keys[]}` | Raw keys (`pane.send_keys`, which works while blocked): Esc, interrupts. Use `/prompt/answer` for options. 409 with the reason for a cloud Session's mirror pane that is not attached to its box (`session.cloud.link`): the pane shows this Mac's shell then. |
| POST | `/agents/:paneId/reconnect` (`?fresh=1`: Reset tab) | Reattaches a cloud Session's mirror tab whose connection to its box dropped ("Cloud Sessions" → Reconnecting). `?fresh=1` clears the pane's screen first (`link.canReset`). → `{ok: true, already}` (`already`: it was attached) only once the attach line ran. 404 not a mirror tab; 409 with what to do instead (something is running in the tab, the tab is on another tmux session, the box is paused or deleted, the prompt couldn't be shown empty, the line never echoed); 502 Instabox unreachable. Localhost only. |
| POST | `/agents/:paneId/focus` | Focuses the pane in the herdr TUI ("Open in herdr"). |

### Screen prompts (an agent stuck on an interactive terminal prompt)

When herdr reports an agent pane `blocked`, the server reads its visible screen and recognises the prompt it is stuck on,
with no model call (`server/src/prompts/screen.ts`; recorded screens in `prompts/fixtures/screens/`). Panes herdr never
calls `blocked` are watched too, but only for a real startup menu (`menuOnly`: a numbered cursor row or an "enter … esc"
footer) — a Devin pane holds its trust and permission menus while herdr still says "working", and Codex's hook review
says "idle"; an idle composer never becomes a card.

- a TUI menu: a cursor (`❯`, `›`, `❭`, `>`) on one of two or more options, numbered or not, usually over a footer like
  "Enter to confirm · Esc to cancel". Devin's permission menu draws its scope as `Allow ← ▓ → Once Exec(gh issue)` on the
  cursor row: each scope is an option `←`/`→` reaches, the rows under it the plain ones `↑`/`↓` reaches. Known menus get
  a plain-English question: Claude Code's folder trust (2.1.331 draws it unnumbered, "No, exit" first), Codex's folder
  trust and hook review, Devin's folder trust, Claude Code's permission menu when no hook holds it ("Do you want to
  proceed?": its one-line summary is the question, the command is `detail`), Devin's "Running command" permission;
- a y/n question: a last line ending in `(y/n)`, `[Y/n]`, `(yes/no)` or npx's `(y)`;
- anything else is `unknown`: the screen's last lines and a reply box.

The prompt is a `ScreenPrompt` (packages/shared `shephrd.ts`) on a `blocked` card: `blocked:<pane>:<prompt id>` in its
Workspace's feed (a Lead or Worker of a Project or Session), or `stuck:<ideaId>:<prompt id>` in the Ideas scope (an idea's
planning agent or Codex job; the idea gets `Idea.needsYou` and its running item `IdeaItem.needsYou`, so the apps say "Needs
you", not "Working"). One card per prompt: the id is the pane plus what the prompt asks (moving its cursor keeps it), and
the card goes when the screen no longer shows it.

- **Destructive.** A prompt that looks like deleting, force, `rm`, overwriting, credentials, `sudo`, or that grants
  permission (a command, folder trust, hooks) has `destructive: true` and a `reason`. The apps show "Careful: <reason>.
  Nothing is picked for you." and give no option a default look. Shephrd never answers such a prompt on its own.
- **The only automatic answers** are the ones that existed before, now also for Claude Code's unnumbered menu: folder trust
  ("Yes") and Codex's hook review ("Continue without trusting") on a pane Shephrd started for a folder it made (a Session's
  worktree; an idea folder, checked by the pane's stamp and cwd). The idea pipeline also answers them later on, when such a
  pane is found stuck on one after its start-up watch ended (a server restart). Any other trust screen is a card.
- **Cloud Sessions.** A cloud Session's panes (Lead and Workers) are read and answered in the box, not on the mirror tab
  ("Cloud Sessions" → Prompts in the terminal), so a prompt waiting in the box gets its card even while the tab is down.
- **Answering** re-reads the screen and refuses (409) when the prompt there is not that one; then it types the answer: a
  menu option as ↑/↓ from the cursor then Enter (never a digit; on a scope row, ←/→ between its scopes), a y/n as `y`/`n`
  then Enter, text then Enter. It re-reads the screen for up to 5 s and says whether the agent moved on.

| Method | Path | Does |
|---|---|---|
| POST | `/screen-prompts/:id/answer` `ScreenPromptAnswer` | `{option: n}` (0-based) or `{text}` → `ScreenPromptAnswerResult {ok, keys, movedOn, prompt}` (`prompt`: what is on screen now when it didn't move on). 409 when the prompt left the screen or changed; 400 for an answer that doesn't fit it (text for a menu, no such option). A cloud Session's pane is answered in its box, never through its mirror tab: 409 when the box can't be reached or Claude Code isn't running in it. Only a prompt Shephrd put on a card has an id here. On the LAN too (below). A `file` request takes no pasted value (400). |
| POST | `/secrets/:id/file?filename=<name>` raw bytes (`application/octet-stream`) | The upload for a `file` request: same reply as `/answer`. 400 a wrong extension, an empty file or a text request, 413 over 1 MB, 409 not open, 403 an unsafe env target. Authenticated like every route (the Mac's `X-Shephrd` + token; a paired phone on the LAN, exact path on the allowlist). The body is never logged or echoed. |

`GET /agents/:paneId/prompt` (the chat's blocked panel) answers a recognised menu or y/n question at once from the same
parser, and asks the model only for other screens.

### Pending prompts (AskUserQuestion and permission requests, from the plugin's hooks)

A Claude Code Session with the shephrd plugin hands its AskUserQuestion calls and tool permission requests to Shephrd as
structured data, and the user answers them from the Mac or the iPhone. No key is typed into the pane: the answer goes
back through the hook. Code: `server/src/prompts/pending.ts`, `routes.ts`; hook `plugins/claude-code/hooks/prompt.mjs`.

- **AskUserQuestion**: a `PreToolUse` hook matched on `AskUserQuestion` gets `tool_input.questions[] {question, header,
  options[{label, description}], multiSelect}` and returns `permissionDecision: "allow"` with `updatedInput: {questions,
  answers: {"<question>": "<label>"}}` (multi-select labels joined with `, `, typed text as is). This is the documented way to
  answer a tool that needs user interaction (https://code.claude.com/docs/en/hooks, "Tools that require user interaction").
  Cancel returns `deny` with a reason Claude reads.
- **Permission**: a `PermissionRequest` hook gets `tool_name`, `tool_input` and `permission_suggestions`, and returns
  `decision {behavior: "allow"}`. "Yes, and don't ask again" adds `updatedPermissions`: the suggestions that only add
  allow rules or directories, or switch to `acceptEdits`. Bypass, `dontAsk` and `auto` modes are never passed on. The hook
  can also return `{behavior: "deny", message, interrupt}`: No (`interrupt: false`), No with your words, and Cancel
  (`interrupt: true`).
- **Waiting and falling back.** The hook waits `SHEPHRD_PROMPT_WAIT_S` (default 300, at most 540; its hooks.json `timeout`
  is 600; a cloud Session's box sets 420, `BOX_PROMPT_WAIT_S` in `cloud/prework.ts`, so a card outlives a short mirror drop). If nobody answers in that time, the hook closes the prompt and prints nothing, and Claude Code shows its normal
  terminal prompt. It does the same outside herdr, with Shephrd down, and for a pane that no Orchestrator owns. In a
  cloud Session's box the hook reaches these same three routes through the return channel (calls `hook_prompt`,
  `hook_prompt_poll`, `hook_prompt_close`; "Cloud Sessions" below), so a box's AskUserQuestion and permission prompts get
  the same card.
- **Behaviour checked on Claude Code 2.1.331.** A permission dialog shows in the terminal while the hook waits, so you can
  still answer there. The hook isn't stopped then, so the server drops the prompt when that tool's `PostToolUse` arrives, or
  on `Stop` / `UserPromptSubmit`. While an AskUserQuestion hook waits, the terminal shows no menu until the hook returns.
- **Liveness.** A prompt is live only while its hook polls, at least every 20 s. One not heard from for 30 s is gone, and
  so is its card. It is held in memory, never stored.

| Method | Path | Does |
|---|---|---|
| POST | `/hooks/claude/prompt` `{input: <hook stdin>, waitSeconds}` | The hook registers a prompt (`X-Shephrd-Pane`) → `{id, pollMs}`, or `{id: null}` when it isn't one (another tool, an unknown pane). A pane waits on one prompt at a time. |
| POST | `/hooks/claude/prompt/:id/poll` | Long poll (≤ 20 s) → `{resolution}` (option indices and text: the hook builds its output from its own unredacted input), `{pending: true}` or `{gone: true}`. |
| POST | `/hooks/claude/prompt/:id/close` | The hook gave up (deadline, signal): the terminal prompt shows. |
| POST | `/prompts/:id/answer` `PendingPromptAnswer` | The app's answer: `{cancel: true}` or `{answers: [{choices: [n…]} \| {text}]}`, one per question (a permission takes one). Returns `{ok, kind}` once the Session's hook has taken it, i.e. the prompt is gone. 409 when it is no longer waiting (answered in the terminal, timed out, interrupted, or the hook didn't collect it within 5 s). 400 for an answer that doesn't fit (wrong count, an unknown option number, two picks on a single-select). On the LAN too (below). |

The prompt is on its Orchestrator as `pendingPrompt` (`PendingPrompt {id, paneId, kind: question|permission, title, body,
options[{n, label, description, effect?}], multiSelect, questions[{header, question, options, multiSelect, layout}], tool, command, alwaysRule, freeText, createdAt,
expiresAt}`), and it sets `needsYou`. It also gets its own Needs-you card: `kind: 'blocked'`, id `prompt:<id>`,
`prompt` set, and `options` mirrored as `{key: n, label, description}`. That card takes the place of the screen-parsed
blocked card, which stays for prompts no hook holds (folder trust, Codex, Devin, OpenCode, a hook that timed out).

### Secret requests (`request_secret`: an agent asks for an API key)

An agent that needs an API key calls `request_secret {name, why, howTo, target?, kind?, accept?}` (the plugin's MCP tool, or the headless
Workspace agent's own tool) instead of asking for it in chat. The user pastes it on a Needs-you card (Mac and iPhone,
with the usual push) and the server writes `NAME=value` into the env file. The agent gets back only `{saved: true, name,
path}` or `{cancelled: true, name, reason?}` (`reason`: `timed out` after 15 minutes, `asked again`). The value is never
kept on the request, so it can't reach a card, an SSE event, a push, a log, the database, memory or the recall index;
it is also registered with `redact.ts` as a literal for the life of the process, so if it shows up in any text later (the
agent `cat`s the file) it is redacted like a typed token.

- `name`: `^[A-Z][A-Z0-9_]*$`. `why`: required, one line, shown on the card (bare URLs in it are clickable). `howTo`: required, short markdown (≤ 2000 characters): numbered steps to create or find the secret with `[text](https://…)` links, direct prefilled ones where the service has them, naming the exact permission, scope or resource and expiry. Missing or blank → 400 `howTo is required: …` so the agent retries with steps. The cards render it as markdown; links open in the browser.
- `target`: absolute, `~/…`, or relative to the caller's base: a Session's worktree, a Project's git top level, or
  Shephrd's data dir (`~/.shephrd`) for the Workspace agent. Default `<base>/.env`. It must be an env file by name (`.env`,
  `.env.local`, `name.env`), its folder must exist, its real path (symlinks resolved; the file itself must not be a
  symlink) must be inside Shephrd's data dir, a Workspace's checkout or a Session's worktree (never `~` or `/` itself),
  not inside `.git`, and, inside a git work tree, gitignored and untracked. Anything else is refused before a card shows
  (400/403, the tool returns the error). The same checks run again at write time.
- Writing: the `NAME=` line (also `export NAME=`) is replaced and later duplicates dropped, or one is appended; every
  other line is kept. The value is trimmed and must be one line (≤ 16 KB); it is written bare when safe, else quoted.
  The file is written through a temp file and renamed, mode 600.
- **A file instead of a value** (`kind: 'file'`, or any `accept`, e.g. `['.p8']`): the card takes a file (Mac: drop it on
  the card or Choose file…; iPhone: the Files picker) and `POST /secrets/:id/file` stores it, mode 600, at
  `<dataDir>/secrets/<NAME><ext>` (the folder is 700; the extension is the uploaded file's, only when `accept` is set;
  a single `accept` entry shows the exact path on the card). The agent still hears only `{saved: true, name, path}` with
  that path. `accept` is a list of lower-case extensions (≤ 12); anything else is refused (400), on the card and by the
  server. Limit 1 MB (`maxBytes`; 413 over it, checked from `Content-Length` before the body is read). With `target`
  (an env file, checked as above) a UTF-8 file also goes into `NAME` there as one double-quoted line with newlines as
  `\n` (≤ 16 KB, no backslash); when that can't be done nothing is saved. The file's text is registered with `redact.ts`.
  Not available in a cloud Session (400). The request, with `kind`, `accept`, `maxBytes` and `envTarget`, survives a
  restart like any other.

| Method | Path | Notes |
|---|---|---|
| POST | `/mcp/secret` `{name, why, howTo, target?, kind?, accept?}` (`X-Shephrd-Pane`) | The plugin opens a request: `{id, name, path, replaces, pollMs, inlineMs}`. A request has no time limit: its card stays in Needs you until the user saves or cancels it. Errors as above. |
| POST | `/mcp/secret/:id/poll` | Waits up to 20 s: `{pending: true}`, or `{result}` (the tool result above). The tool polls for `inlineMs` (60 s) so a quick answer returns inline. |
| POST | `/mcp/secret/:id/detach` | The tool stops waiting: `{result}` if the user answered meanwhile, else `{pending: true, id, note}` and the request stays open. A caller not polling for 60 s is detached the same way. When the user later saves or cancels, the requester is told: a `[report]` to the Workspace agent (its own tool), or a `[shephrd]` message typed into the requesting Session's pane (a cloud Session's goes into its box), with `{saved: true, name, path}` or `{cancelled: true, name}`, never the value. A busy or blocked pane is retried a few times, then the Workspace agent is told to pass it on. Open requests (metadata only, boxes included) persist in `<dataDir>/secret-requests.json` and come back detached after a restart. |
| POST | `/mcp/secret/:id/close` | Drops the request and its card (a cloud call that could not bind its box). |
| POST | `/secrets/:id/answer` `SecretAnswer` | The app's answer: `{value}` or `{cancel: true}`. Returns `SecretAnswerResult {ok, saved?, cancelled?, name, path?}` (never the value) once the file is written. 409 when it is no longer open (answered or cancelled already), 400 a bad value, 403 when the file stopped being safe. On the LAN too (below). |

The card: `kind: 'blocked'`, id `vault:<id>`, `secret: SecretRequest {id, name, why, howTo, target, replaces, who, paneId,
orchestratorId, workspaceId, createdAt, kind, accept, maxBytes, envTarget}`, no options or actions. The notification title is `Secret · <who>
needs <name>`.

**From a cloud Session's box** (#188): the same tool, the same routes, the same card, but nothing is written on this
Mac. The box's call (`kind: 'call'`, `tool: 'request_secret'`) runs a server-side handler (`server/src/secrets/cloud.ts`)
that drives `POST /mcp/secret` → `/poll` (repeated) → `/close` on loopback as the mirror pane, so `guard.ts` and
`scope.ts` judge it as a local Session. For a cloud caller the target is always the box's `~/.config/shephrd/env`
(`target` must be absent or exactly that; anything else is 400), `replaces` is always false, and the card summary says
"in its cloud box". When the user saves, the value goes into the box over `instabox exec` **stdin**, base64'd inside a
script (`server/src/cloud/envwrite.ts`: `umask 077`, folder 0700, file 0600, a symlinked file refused, every `NAME=` /
`export NAME=` line dropped and the new one appended through a temp file and `mv`), never in argv, the outbox, the
inbox or a log. A failed box write answers the app 502 (redacted, the value cut out) and the request stays open; a
request whose handler is gone answers 409. The box gets `{saved: true, name, path: "~/.config/shephrd/env"}` or
`{cancelled: true, name, reason?}`. The plugin waits up to 18 minutes for this tool (the server's 15 plus grace), and the
bridge keeps the box on the 1 s poll (with no push channel up) and holds its lease while the handler runs.

## Credits and quota

| Method | Path | Does |
|---|---|---|
| GET | `/credits?range=24h\|7d&refresh=1` | `CreditsResponse` (`packages/shared/src/credits.ts`): one `CreditSnapshot` per provider (`id`, `label`, SF Symbol `icon`, `state` `ok`/`warn`/`over`/`unknown`/`not_connected`/`error`, `used`, `limit`, `balance`, `unit`, `resetsAt`, `fetchedAt`, `stale`, `hint`, `error`, `history`) plus `worst`. Always 200: a failing provider is its own `error` (redacted, cut; never an upstream body or a key), and its last good reading is served with `stale: true`. A provider with no key or sign-in is `not_connected` with a `hint`. warn at ≥80% of `limit`, over above 100% (a balance-only provider such as NoMac uses fixed balances: warn under $3, over under $1). Readings are cached per provider (60 s; 5 min for GitHub and the LLM keys) and shared by every client; `refresh=1` skips the cache at most once per 15 s. `history` is the range's samples (one per 5 min, kept 8 days, at most 200 points). Providers: GitHub Actions (minutes this month from `gh api /users/{login}/settings/billing/usage`, the server's sign-in with the `user` scope; the report has no included-minutes figure, so `limit` is null), LLM API spend (`ANTHROPIC_ADMIN_KEY` / `OPENAI_ADMIN_KEY`, optional `SHEPHRD_LLM_BUDGET_USD`), Instabox (`instabox usage`), NoMac (`nomac whoami`). Code: `server/src/credits/`. |

## Host CLI (`host_cli`: a box borrows the server's Railway / Vercel / gh login)

A cloud Session's box is not logged in to Railway, Vercel or GitHub Actions; the Shephrd server is. `host_cli {tool: 'railway' | 'vercel' | 'gh', args: string[], cwd?: 'repo'}` (the plugin's MCP tool; a box's call `kind: 'call'`, `tool: 'host_cli'`, a detached handler in `server/src/cloud/calls.ts`) asks the server to run one allowlisted command with its own login and send back `{exitCode, stdout, stderr, truncated?, timedOut?, note?}`. The box never gets a credential. Boxes only: a local Session is refused (400, "run the CLI directly"). Design and code: `server/src/hostcli/` (docs/overview/STRUCTURE_SERVER.md), box-side guidance: docs/host-cli.md.

| Method | Path | What it does |
|---|---|---|
| POST | `/mcp/host-cli` `{tool, args, cwd?}` | The one route (localhost only, `X-Shephrd-Pane`, through `guard.ts`; not on the LAN allowlist). `args` is an argv array, never a shell line. 200 `{exitCode, stdout, stderr, …}` (a non-zero `exitCode` is still 200: the CLI's own answer); 400 refused by the allowlist (the reason says what is allowed) or not a cloud Session or a bad `cwd`; 403 the user said no / nobody approved within 10 minutes / the card was withdrawn; 409 no repo checkout, or the project isn't linked (`.vercel/project.json` missing: the error names the file and the `vercel link` to run on the server); 429 rate limit or server busy; 502 the CLI isn't installed on the server (the error says to ask the Workspace agent to set it up and not to retry; `SHEPHRD_HOST_CLI_NPX=1` enables a pinned `npx --yes` fallback). Token auth: `RAILWAY_TOKEN` / `RAILWAY_API_TOKEN`, `VERCEL_TOKEN`, `VERCEL_ORG_ID`, `VERCEL_PROJECT_ID` from the server's env or `~/.shephrd/.env` go into that child's environment only (docs/host-cli.md). |
| GET | `/host-cli/audit?limit=` | The audit log, newest first (default 100, at most 500). Not on the LAN allowlist. |

**Verdicts.** Everything is decided by `hostcli/policy.ts` from the parsed argv (a command path in a table, flags that command lists, values and positionals in a plain charset; nothing before the command, no `--`):

- *Read-only, runs at once:* `railway whoami | status | logs | variables [list] | deployment list`, `vercel whoami | ls | inspect | logs | env ls | project ls | domains ls`, `gh auth status | pr list|view|status|checks | issue list|view | run list|view | workflow list | release list|view`. `railway variables` is run with `--json` and only the **names** come back; values never leave the server. Logs are read for 20 s and stopped (`timedOut`, exit reported 0 with a note), never followed: `--follow`, `-f` are refused; narrow with `--lines` / `--since`.
- *Mutating, run only after a Needs-you approval:* `railway redeploy | variables set | domain`, `vercel deploy | redeploy | rollback | promote | env add|rm | domains add|rm | alias set`, `gh run rerun|cancel | workflow run`. The card is the ordinary permission card (`PendingPrompt`, `tool: 'HostCli'`, id `prompt:<id>`, answered with `POST /prompts/:id/answer`, options Yes / No): title `<Session>: <command> on the Shephrd server?`, the exact command typed (redacted), the Workspace and linked project. The Workspace agent may approve non-production ones for the user; a production change (`PRODUCTION:` in the title: `--prod`, `rollback`, `promote`, domains and aliases, a Railway change with no non-prod `-e`, a Vercel env change touching production) is refused to it (`isProdHostCli`) and stays the user's call. Nobody answering in 10 minutes is a no. No new wire type: it reuses `PendingPrompt`, so the Swift mirrors are unchanged.
- *Never:* `vercel env pull`, `vercel pull`, `railway run | shell | ssh | up | login | logout | link`, `gh api`, `gh auth token`, tokens and credential flags (`--token`, `-t`), `--cwd`, `--scope`, `--repo`, any flag a command doesn't list (so no `--json` on variables), shell passthrough. Anything not in the table is refused with the list of what is available.

**Where it runs.** `cwd: 'repo'` only: the Workspace's checkout on the server (`Workspace.root`), read-only use, so `.vercel/` and the Railway link resolve. The process gets an argv array and no shell (`spawn`, `shell: false`, stdin closed), a trimmed environment (the CLIs' own login variables and `HOME`, not the rest), a 60 s limit (20 s for logs; the whole process group is killed), and at most 2 MB kept per stream. `vercel deploy` uploads the *server's* checkout, not the Session's branch (the card says so).

**Output.** ANSI and control bytes stripped, `redact()` plus every secret-looking value of the server's own environment removed literally, then capped at 200 KB total (stdout + stderr; the middle is cut with `[… N bytes cut …]` and `truncated: true`), and kept under the 256 KB a box can receive after JSON escaping.

**Limits and audit.** 30 calls per 10 minutes per Session (every call counts, refused ones too; 429), at most 4 running at once. Every call appends a JSON line to `<dataDir>/host-cli-audit.jsonl` (mode 600, rotated at 2 MB): `{ts, session, sessionId, paneId, workspaceId, tool, args (redacted), verdict: allow|approve|deny|limit, approvedBy: user|workspace-agent|null, declined?, exitCode, timedOut?, durationMs, reason?}`. It is not in the ledger.

## Dev mode: request ids and the server log

Every `/api` request gets an id: the app's `X-Request-Id` (6–64 of `[A-Za-z0-9._-]`) or a fresh one, answered in the `X-Request-Id` header and written on every log line made while the request is served. A request that ends in a 4xx/5xx (or that the client drops before the answer) is logged as `[http] METHOD /path → status in N ms (request <id>) — <the route's {error}>`: path only (no query), never a body. A chat send that fails also logs `[chat-send] <route> failed (<status>): <reason>` (no message text), including a Workspace-agent message the route accepted and the agent then could not take.

### `GET /api/dev/logs?since=&limit=&level=&q=&requestId=`

The server's own log, read-only: `DevLogPage` (`entries[]` oldest first `{seq, ts, level, text, requestId?}`, `next` = newest `seq`, `gap`). `since` = last `seq` seen (a tail), no `since` = the newest `limit` (≤ 2000, default 500). `level` is the minimum (`debug|info|warn|error`), `q` a case-insensitive text search, `requestId` one request's lines. Lines are redacted (`redact.ts`) when written, cut at 2000 characters, kept in a ring of the newest 5000, and the body goes through `redactJsonBodies` again. A restart starts `seq` over (`next` below your `since`: start again).

Who can read it: the localhost listener (the guard), and over the LAN only a **full**-scope device. It is not on `LAN_ALLOWLIST`: a phone-scoped device gets 404, an unpaired caller 401. Tests: `server/src/devlog/devlog.test.ts`, `lan/lan.test.ts`.

### Retrying a chat send

`POST /api/agents/:paneId/prompt` takes `clientId` too (like `/workspaces/:id/agent/messages`, `/sessions/:id/messages`, `/ideas/:id/messages`): a repeat of an id already taken (for an hour) answers `{ok: true, duplicate: true}` and types nothing; a send that failed gives its id back. The Mac keeps a message whose send failed ("Not sent: <reason>"), sends it again once by itself when the event stream reconnects (or ~4 s after a transient failure), then leaves Retry / Dismiss to you.

## Terminal (a shell on the server's machine)

`/api/terminals` gives a Workspace's **Terminal tab** in the Mac app (the tab strip's +, or View → New Terminal, ⌥⌘T) a persistent shell on the machine running the server. It is a command runner, not a terminal emulator: `bash` on pipes (no PTY), so `cd` and exports persist between commands but vim, top and password prompts do not work. Wire types: `TerminalInfo`, `TerminalEvent` (`packages/shared/src/terminal.ts`).

| Route | |
|---|---|
| `GET /terminals?workspaceId=` | `TerminalInfo[]`: the open shells (`id`, `cwd`, `home`, `running`, `exit`, `seq`, `workspaceId`), only that Workspace's with the query. The app asks when a Workspace opens, to bring its Terminal tabs back. |
| `POST /terminals` `{workspaceId?, cwd?}` | 201 `TerminalInfo`. `workspaceId` makes it that Workspace's tab: it starts in the Workspace's root (404 for an unknown Workspace). `cwd` must be an existing folder (400 otherwise); default the Workspace's root, else the home folder. At most 8 shells (429 `close one first`): one is never closed behind the user's back. |
| `GET /terminals/:id/stream?since=<seq>` | Server-Sent Events of `TerminalEvent`: `hello` (the shell, and `truncated` when `since` is older than the kept scrollback), then the output after `since`, then live `output {seq, text}` (stdout and stderr merged in order, escape sequences and control bytes removed, a lone `\r` becomes a line break, batched about every 40 ms), `state {running, cwd, exit, command?}` when a command starts or ends, `closed {reason}`. The server keeps the last ~1 MB per shell, so a reconnect (`since` = last `seq`) or a reopened window replays what it missed. 404 once the shell is gone. |
| `POST /terminals/:id/run` `{command}` | 202. One command at a time (409 while one runs), ≤ 32,000 characters (413), not blank (400), 404/410 for a closed shell. The command is `eval`ed in the shell with its stdin on `/dev/null`, so a command that reads input ends instead of hanging. A command that prints over 16 MB is stopped. |
| `POST /terminals/:id/interrupt` | Ctrl-C: SIGINT to every process under the shell. A shell that ignores it for 3 s (a builtin loop) is killed and replaced in the same folder (`[did not stop; the shell was restarted]`, exit 130). |
| `DELETE /terminals/:id` | Ends the shell and everything it started. |

**Safety model.** The routes sit inside `apiRouter`, so they have exactly the access every other route has and no auth of their own, no new port and no way around `http/guard.ts`: on the app's listener, a loopback Host, no foreign Origin and `X-Shephrd: 1` on writes (a missing header answers `403 {"error":"missing X-Shephrd header"}`); over the LAN, a paired device's token (401 without) and **only a full-scope device** (it already drives agents with bypassed permissions): they are not on `LAN_ALLOWLIST`, so a phone-scoped device gets 404. A full-scope write lands in the LAN audit log like any other (method and path, never the command). A shell runs as the server's user and sees its environment. Output is sent as it is, not through `redact.ts`: it is the owner's own shell, and hiding what a command printed would be wrong. Command history is the app's, in memory, never stored by the server; commands are not logged. Idle shells nobody watches are closed after an hour, and all of them when the server stops. Tests: `server/src/terminal/terminal.test.ts`; a live round trip: `SHEPHRD_PORT=4959 node server/scripts/e2e-terminal.ts` against a scratch server.

## Take over (a Session's real terminal)

Looking at, and typing into, the actual terminal of a Session: a local herdr pane, or Claude Code in tmux in a cloud Session's box. The Mac app's **Take over** button (Project header) swaps the chat for it. Types: `packages/shared/src/takeover.ts`.

| Route | |
|---|---|
| `GET /agents/:paneId/takeover/stream?client=<id>` | Server-Sent Events of `TakeoverEvent`: `hello` (runner `local`/`cloud`, who writes), then `screen` (the whole visible terminal: `cols`, `rows`, `cursor`, `lines`) on every change (local ~250 ms, cloud ~700 ms poll, only while someone watches), `writer` on every change of who may type, `closed` when the terminal can't be read (box paused, pane gone, 4 failed reads). Any number of viewers; no lease needed. |
| `POST /agents/:paneId/takeover` `{clientId, force?}` | 201 `{lease, writer}`: the one writer lease. 409 (`writer` names the holder) while another client holds it, unless `force`. `lease` is a secret that must come with every input. |
| `POST /agents/:paneId/takeover/input` `{lease, data}` | `data` is base64 of 1–65,536 bytes, typed into the terminal in order. 409 nobody holds the lease, 403 wrong lease (it was taken, released or expired), 400 bad data. |
| `POST /agents/:paneId/takeover/release` `{lease}` | Gives the lease back. Always 200 (releasing what you no longer hold is not an error). |

**What is byte-exact and what is sanitized.** Input is bytes, exactly as typed. *Cloud*: `tmux send-keys -H <hex>` into the Session's pane in the box: every byte, including ESC sequences, control bytes and invalid UTF-8, untouched (the only text that reaches the box's shell is hex pairs). *Local*: herdr has no raw-bytes call, so the bytes are cut into runs: the keys herdr names (arrows, Enter, Esc, Tab, Shift+Tab, Ctrl+letter, Alt+letter, Backspace as `ctrl+h`) go as `pane.send_keys`, everything else as `pane.send_text`, in order, nothing dropped (a bracketed paste is one text, so its newlines are not Enter). Output is the opposite: herdr has no raw output stream either (`pane.read` is a snapshot), so the stream is the screen, as rows of text with SGR styling (colours, bold, dim, italic, underline, reverse) only. Every other escape sequence (cursor moves, OSC titles and hyperlinks, mode switches, DCS) and control byte is removed on the server (`takeover/screen.ts`) and ignored again by the app, rows are cut to 400 columns and 200 rows, so nothing in a frame can move the cursor or draw outside the grid. Not carried: mouse, scrollback above the screen, images, hyperlinks. The view follows the Session's terminal size; a resize from the app is not sent (herdr cannot resize a pane, and resizing the tmux window would reflow the mirror tab).

**Safety model.** Routes sit inside `apiRouter` (localhost guard; over the LAN a full-scope device only: not on `LAN_ALLOWLIST`, so a phone gets 404; full-scope mutations are in the audit log without bodies). In addition a request carrying `X-Shephrd-Pane` (every agent's MCP and hook call) is refused with 403, so an agent can't drive another Session's terminal through here. The lease is one random secret per claim, compared in constant time; it lapses 15 s after its holder's stream is gone (when others still watch) and after 10 minutes without typing. Claims and releases are logged (pane id only), never keystrokes. Frames are not redacted, like the Terminal tab: they are the owner's own terminal.

## Harnesses

A tab or Session runs one of four harnesses (`TabAgentKind`: `claude`, `codex`, `opencode`, `devin`), chosen by the app's
`POST /workspaces/:id/tabs {kind}`, the shephrd MCP `start_project {kind}` or the Workspace agent's
`spawn_session {harness}`. Every one is read from its own transcript (`GET /agents/:paneId/content` `mode: 'transcript'`):

| Harness | Transcript | Found by | Launched with |
|---|---|---|---|
| Claude Code | `~/.claude/projects/*/<session>.jsonl` | herdr's session id | — |
| Codex | `~/.codex/sessions/YYYY/MM/DD/rollout-*-<id>.jsonl` (`item_completed` items; legacy `event_msg`/`response_item`) | herdr's session id, else the newest interactive rollout in the pane's cwd (never an acpx / `codex exec` / subagent one) | `--no-daemon -c check_for_update_on_startup=false` |
| OpenCode | `~/.local/share/opencode/opencode.db` | herdr's session id, else the newest in the cwd | — |
| Devin | `~/.local/share/devin/cli/sessions.db` (`message_nodes`, the main chain from `sessions.main_chain_id`, across compactions) | herdr's session id, else the newest visible session in the cwd | — |

Until a transcript is found the chat is the pane's screen, counted in `GET /stats/transcripts` under the
`FallbackReason` `codex-not-found` / `devin-not-found` / `opencode-not-found`.

All four get the Session brief and outcome footer as their first message (once the pane has settled with no startup menu
on screen: folder trust, Codex's hook review). Codex, OpenCode and Devin also get the Shephrd role line Claude Code's
SessionStart hook adds. Their shephrd MCP server is in their own config (`plugins/codex/install.sh`,
`plugins/devin/install.sh`, `plugins/opencode/install.sh`); `spawn_session` returns a `warning` when it is missing.
For Claude Code the shephrd MCP comes from the `shephrd@shephrd` plugin, and `spawn_session` returns a `warning` when
(a) the plugin is not installed, (b) `enabledPlugins["shephrd@…"]` is `false`, (c) the plugin's marketplace is a directory
that no longer holds `.claude-plugin/marketplace.json` (the plugin then fails to load with `cache-miss`) and Shephrd could
not repair it, or (d) `settings.json` / `plugins/known_marketplaces.json` in Claude's config dir is not valid JSON, which
Shephrd never overwrites. Before each local Claude launch, and at server start, Shephrd repoints a stale directory
marketplace at the server's own checkout (`setup/plugin-marketplace.ts`); it never writes a temporary path (`/tmp`,
`os.tmpdir()`, `~/.shephrd/worktrees/…`, or a git worktree: `.git` is a file) there, falling back to the worktree's main
checkout when that is known, else it only warns. No Workspace policy hides the shephrd server from a Session.

Claude Code only (hooks): AskUserQuestion and permission prompts held for the app (`/hooks/claude/prompt`, "Pending
prompts" above) and live activity (`/hooks/claude`). On the other harnesses a question or permission prompt is the
terminal's own: the screen-parsed blocked card answers it by keys, when herdr reports the agent `blocked` (for Devin
that needs herdr's own Devin integration, `herdr integration install devin`; without it herdr reports a waiting Devin
as `done`).

Every question carries every option Claude sent, with its description, never trimmed. Each question's `layout` tells the apps how
to draw it (`promptLayout`): `buttons` (compact buttons that wrap onto the next line) when one pick answers it and every
option is a bare label of at most 32 characters, else `boxes` (a full-width box per option with label and description;
checkboxes plus Submit when `multiSelect`). A permission's question is always `boxes`.

### The primary harness (`GET`/`PUT /api/settings`)

When the caller doesn't pick a harness the server's primary harness decides (`server/src/settings.ts`, kept in
`<dataDir>/settings.json`, global to Shephrd — nothing in a repo is ever read for it). `GET /api/settings` →
`HarnessSettings` `{orchestrator, worker}`; `PUT /api/settings` takes either field alone (each must be a `TabAgentKind`,
400 otherwise) and answers the whole stored object. `orchestrator` covers the Workspace agent tab
(`/workspaces/:id/workspace-agent`, `/hooks/workspace-created`), a Project (`/workspaces/:id/tabs` or `start_project`
without `kind`), a Session (`spawn_session` without `harness`) and an idea's planning agent; `worker` covers a local
`spawn_worker`. Both default to `claude`. Cloud Sessions always run Claude Code; the headless
Workspace agent follows `orchestrator` (Claude on the Agent SDK, Codex and Devin on acpx), unless it runs on eve: eve is chosen on its own (`PUT /api/orchestrator/harness`) and a change of `orchestrator` leaves it in place (`followPrimaryHarness`). The Mac edits it in Settings → General; the phone in its Settings page (`/api/settings/phone`, below). Both routes are on the LAN allowlist.

### Prompt enrichment (`GET`/`PUT /api/settings/enrich`)

Before a new Session (local or cloud) starts, a short read-only Agent SDK pass over the repo
(`server/src/workspace-agent/enrich.ts`) appends an advisory `## Context Shephrd found` block (relevant files,
STRUCTURE docs, related PRs, existing behavior, pitfalls, acceptance criteria, skills) to the Workspace agent's prompt.
The prompt itself is never changed. `EnrichSettings` `{enabled, model, timeoutSeconds}` (default `true`,
`claude-sonnet-5-5`, 75 s; kept in `<dataDir>/enrich.json`); `PUT` takes any field alone. `spawn_session` takes
`enrich: false` to skip it for one call. The block (≤ 4000 chars) is stored on the ledger request as
`RequestRecord.enrichment`, so `GET` of a request and `read_session` show it. A timeout, error or missing SDK logs one
`[enrich]` line and the Session starts with the original prompt. The pass runs beside the rest of the spawn (triage, fetch,
worktree, tab or box); only the first message waits for it. Every spawn logs one `[spawn]` line with its stage times.

### Phone settings (`GET`/`PUT /api/settings/phone`)

The iPhone's Settings page (`server/src/phone-settings.ts`, wire types `packages/shared/src/phone-settings.ts`, Swift
`mac/…/Models/PhoneSettings.swift`). A narrow projection of the Mac's settings routes, which stay off the LAN allowlist
(`/api/orchestrator/model`, `/api/orchestrator/harness`, `/api/instabox*`): the same files are read and written, with the
same side effects (a harness switch reconfigures the Workspace agents and moves the primary, a primary change queues
open local sessions for migration), but only these fields.

`GET` → `PhoneSettings`:

- `agents` (`HarnessSettings`) and `agentKinds`: the primary harness for new agents and new Workers.
- `orchestrator`: `harness` (`claude` | `codex` | `devin` | `eve`), `driver`, `harnesses`, `model` (Codex/Devin
  `--model` or eve's model; null = default; on Claude set from the Mac only); `endpoint` `{provider, model, tokenSet, modelPinned}`
  (Claude's Anthropic-compatible endpoint: `provider` is `"Anthropic"` or the endpoint URL's **host only**, never its
  path or the token); `eve` `{defaultModel, provider, keySet}` (host only; the key as a boolean).
- `sandbox` (Instabox; null when it couldn't be read): `installed`, `signedIn`, `githubSet`, `claudeSet`, `ready`,
  `enabled`, `maxBoxes`, `dailyUsd`, `maxBoxesLimit` (50), `dailyUsdLimit` (500), `boxes`, `error` (redacted; also says when the CLI can't run Shephrd's flags, naming the binary and the fix: `CliUnsupportedError`, docs/plans/cloud-agents.md "The Dec 18 CLI wrapper"). No account
  login, sign-in code or Secret name.

`PUT` with `PhoneSettingsUpdate` (every part optional) → the new `PhoneSettings`:

| Field | Accepts | Effect |
|---|---|---|
| `agents.orchestrator`, `agents.worker` | a `TabAgentKind` | as `PUT /api/settings` |
| `orchestrator.harness` | `claude`, `codex`, `devin`, `eve` | as `PUT /api/orchestrator/harness` with the harness's own driver (sdk / acpx / acpx / eve); a switch clears `model` unless one is sent |
| `orchestrator.model` | a model id (the `/api/orchestrator/*` grammar: `^[A-Za-z0-9][A-Za-z0-9._:/@+[\]-]{0,199}$`) or null | the acpx / eve model; 400 while the harness is Claude |
| `orchestrator.endpointModel` | a model id or null | Claude's model on its endpoint (`orchestrator-model.json`); 409 when `SHEPHRD_ORCHESTRATOR_MODEL` pins it. The endpoint URL and token are not writable here |
| `sandbox.enabled` | boolean | Instabox's "Run every Session in Instabox"; turning it on before `ready` is 409 |
| `sandbox.maxBoxes` | whole number 1…50 | boxes alive at once |
| `sandbox.dailyUsd` | number above 0, at most 500 | daily spend limit |

Anything else is refused with 400 before a write: an unknown field at any level (`baseUrl`, `token`, `github`…), a wrong
type, an unknown harness or kind, a model id outside the grammar, a cap out of range, and `agents.orchestrator` with a
different non-eve `orchestrator.harness` in the same body (the two are one setting). The checks that need state (a Claude
model on a pinned endpoint, Instabox not ready) also run before the first write, so a refused body changes nothing.

## Workspaces and Projects

| Method | Path | Does |
|---|---|---|
| POST | `/workspaces/:id/workspace-agent` `{kind?}` | Starts the Workspace agent: a tab labelled `Workspace agent` stamped `shephrd_level=workspace`, on `kind` (any `TabAgentKind`) or the configured `orchestrator` primary harness. Returns `NewTabResult`. 409 when one exists. |
| POST | `/hooks/workspace-created` `{workspaceId, kind?}` | Called by the herdr plugin on `workspace.created`: starts the new Workspace's Workspace agent unless it's a linked worktree, has no folder, is home or `/`, already has one, or `SHEPHRD_AUTO_WORKSPACE_AGENT=0`. Returns `{started: true, tabId, paneId}` or `{started: false, reason}`. |
| — | `AgentStatus` `dead` | Not a route: `Agent.status` / `SpawnedAgent.status` / the tab status is `dead` when a cloud Session's Claude Code process is gone from its box (Shephrd found it: the bridge's quiet probe, a close, or the health check; herdr never reports it). It is not "working": `close_session` accepts it (`discard: false` still refuses unpushed work in the box, saying its agent has exited and to reopen the Session or use `discard: true`), `send_to_session` answers `box_no_agent`, and the Session health check says "agent died in box: <evidence>" with reopen or close as the way out. Back to `working` as soon as a hook or a Message shows the agent running. |
| POST | `/hooks/herdr` | Called by the herdr plugin on an agent status change or a rename: re-reads herdr now instead of on the 5 s poll. `{ok}`. |
| POST | `/workspaces/:id/tabs` `{kind?, prompt, images?, runner?}` | Starts a Project: a new tab with an agent (`kind`: `TabAgentKind`, `claude` \| `codex` \| `opencode` \| `devin`; omitted: the configured `orchestrator` primary harness), `prompt` as its first Message. Returns `NewTabResult`. 400 for another kind. `runner: 'cloud'` (the + menu's "Instabox Session…") starts an Instabox Session instead: Claude Code only (400 otherwise), through the same `spawnSession(runner: 'cloud')` as `start_project` (`tabs/cloud-tab.ts`, `runnerBy: 'user'`; images are not sent), `{tabId, paneId}` of the mirror tab; 409 while Settings → Instabox is off, the cloud caps' own status when refused, 422 when the repo has no GitHub origin or commits. |
| GET | `/workspaces/:id/feed?before=` | The Workspace's Group chat (`FeedPost[]`). |
| GET | `/workspaces/:id/logo` | The Workspace's logo (`Workspace.logo.url`): a 256 px PNG, or `?original=1` the file as found in the repo. Sandboxing CSP, `nosniff`, immutable (the URL carries `?v=<foundAt>`). 404 without one. Also on the LAN allowlist. |
| POST | `/workspaces/:id/logo/refetch` | "Refetch logo": run the Workspace's logo run again now (a headless read-only Claude Code run over its repo, plus a scan of the usual places). 202 `{ok}`; the result arrives in `Workspace.logo` with the next `state`. 404 for an unknown Workspace, 400 when it has no repo folder. |
| GET/PUT | `/workspaces/:id/runner-default` `{runner: 'auto' \| 'local' \| 'cloud'}` | Where new Sessions run (`RunnerPin`; `Workspace.runnerDefault`, also in `state` for the phone to read). Precedence in `chooseRunner`: the Workspace agent's `spawn_session {runner, runnerReason}` → this pin → auto (Instabox on: a box when the repo can run in one). A `cloud` pin still falls back to this machine where a box can't work (no GitHub origin, no commits, a non-Claude harness, Instabox off), with its own reason. Every Session records `{reason, chosenBy}` (`shephrd_runner_reason` / `shephrd_runner_by` pane stamps → `SessionInfo.runnerReason/runnerBy`, `ExecutionInfo.reason/chosenBy`; `chosenBy` is `workspace-agent`, `workspace-default`, `server-fallback` or `global-default`); Workers record `chosenBy` (`SpawnedAgent.chosenBy`). `spawn_session` refuses a `runner` without a `runnerReason`. Not on the LAN allowlist (full scope writes). Code: `server/src/workspaces/runner-pin*.ts`. |
| GET | `/workspaces/known` | `KnownWorkspaces` `{known: KnownWorkspace[], home}`: repos a Workspace agent has run in (`workspace_agents`), newest first, that have no Workspace open now and still pass the checks below. `KnownWorkspace` = `{root, name, lastSeenAt}`. Also on the LAN. |
| POST | `/workspaces/refresh` | The app was opened: syncs every Workspace's checkout with its remote and re-profiles what moved (throttled). `{ok}` at once. |
| DELETE | `/workspaces/:id` | `{ok}`: removes a Workspace from the list for good, recorded by repo (`removed_repos`), so it stays gone while herdr still has a workspace on that repo; opening the repo again (`POST /workspaces`) brings it back. Closes no herdr workspace or pane. 404 for an unknown Workspace. Not on the phone's allowlist. **One Workspace per repo in `state`:** herdr workspaces whose panes are in the same repo (the same git common dir, so a subfolder or a linked worktree of it counts; else the same normalised `origin`, so two clones of one origin also merge) are one Workspace. Code: `server/src/workspaces/repo-identity.ts`, `herdr/model.ts`. |
| POST | `/workspaces` `{root}` or `{repoUrl, parentDir}` (+ optional `allowDuplicateRepo`) | `OpenWorkspaceRequest` → `OpenWorkspaceResult` `{workspaceId, root}`: opens a herdr workspace (`workspace.create`, unfocused, labelled with the folder name) on an **existing** git repo and returns once it is in `state`. `root` is absolute or `~/…`. Refused with `{error}`: 400 not a path, relative, or containing `..` (checked before `~` is expanded); 403 outside home after resolving symlinks (home itself too); 404 no such folder; 422 not a git repo or a linked worktree (`.git` is a file); 409 already open (`workspaceId` of the open one) or being opened. For `{repoUrl, parentDir}`, first clones an HTTPS, `ssh://`, or scp-style SSH URL into `parentDir/<repo-name>` (one trailing `.git` removed). `parentDir` must be an existing absolute directory inside home (home itself is allowed), resolved through symlinks, with no `..`. A pre-existing destination, including an empty folder or symlink, is 409. Mixed request forms, unsafe URLs, local paths and helper protocols are 400. Clone failures/timeouts are 502 and remove only the newly reserved partial checkout; opening failures retain the completed checkout and return its path for retry with `{root}`. Git runs with argv (no shell), a five-minute timeout, no prompts, hooks, templates, submodules, inherited Git configuration or HTTPS redirects. SSH uses existing keys/agent and known hosts. An HTTPS URL on `github.com` clones with the Mac's `gh` login: git is given `gh auth git-credential` as the credential helper for `https://github.com` alone (the token goes from `gh` to git over a pipe, never in argv, the URL, the environment or the new checkout's config; no other inherited configuration is read), so a private repo the login can read clones by URL, and a failure for a missing login or an unreadable or mistyped repo is 502 "GitHub wouldn’t let this login clone that repository. Check the URL, connect GitHub (gh auth login), or add it from the GitHub picker." Without `gh` installed that clone is anonymous with the same message. Only the Mac itself and a full-scope device get the login: for a **phone-scope** LAN device every HTTPS clone is anonymous, `github.com` included (public repos only; the picker's `POST /github/clone` is its way to a private one, limited to repos the login lists). HTTPS to any other host is anonymous (use SSH for private repos there). Nothing in the repository is executed during cloning. The original `{root}` behavior is unchanged. The herdr plugin's `workspace.created` hook then starts its Workspace agent as for any new workspace. Code: `server/src/workspaces/open.ts`. Also on the LAN. **One Workspace per git repo:** a path whose git root, or normalised `origin` remote (ssh/https/`.git` forms are one), matches another live Workspace (another clone, or a subfolder of one) is refused 409 `{error: "This is the same repo as <name> (<path>). Open that Workspace instead.", code: "duplicate_repo", workspaceId}` (`DuplicateRepoError`; the message names the Workspace and its path), nothing existing is touched; `allowDuplicateRepo: true` is the explicit "Open anyway" (the Mac sheet's button; the phone shows the refusal and has no override). A URL is compared by its origin **before** it is cloned, so a refusal leaves no folder. A subfolder or linked worktree of an open repo gets `code: "inside_open_repo"` instead, which can't be overridden. A repo without an origin is compared by git root only; a non-git folder skips the check (`server/src/workspaces/repo-identity.ts`). |
| POST | `/orchestrators/:id/message` `{text}` | Message to an Orchestrator's Lead agent. |
| GET | `/sessions/:id/chat` | `SessionChat` (`ChannelContent & {paneId}`): a live Session or Project tab's Lead chat, paged like `/agents/:paneId/content` (`?limit=&before=`). Follow SSE `messages` for `paneId`. 404 for an unknown tab or the Workspace agent's. Also on the LAN. Code: `server/src/http/session-chat.ts`. |
| POST | `/sessions/:id/messages` `{text, attachments?, clientId?}` | `{ok}` (`{ok, duplicate: true}` for a `clientId` already sent, not sent twice): a message to that tab's Lead agent (with images uploaded to the Session's Workspace first, as for the Workspace agent: "Chat attachments"), as `/orchestrators/:id/message` sends it (logged in the Group chat as yours). Only a Session or Project tab (404 for the Workspace agent's); 400 for empty text. Also on the LAN. |
| GET | `/orchestrators/:id/plan` | `ProjectPlan`, 404 before the agent first reports. |
| GET | `/orchestrators/:id/workers` | `WorkerContent[]`: every Worker of the Project with its transcript. |
| POST | `/orchestrators/:id/close` `{force?}` | `CloseResult`. |
| GET | `/orchestrators/:id/close-check` | The Close check alone (`CloseCheck`), closing nothing. 404 for an unknown Orchestrator. |
| POST | `/orchestrators/:id/verdict/correction` `{checkId, verdict}` | The Verdict chip's "wrong" control: logs the correction and returns the updated Verdict. 400 for a bad body, 409 when the check can't be corrected. |

### Keys & secrets (`/api/keys`: every credential the server reads)

Settings → Keys & secrets on the Mac, a read-only list on the iPhone. One registry (`server/src/secrets/registry.ts`,
routes `secrets/keys-routes.ts`, wire types `packages/shared/src/keys.ts`, Swift `mac/…/Models/Keys.swift`) knows where
each credential lives and is the one lookup every reader uses (eve, voice calls, Composio, the orchestrator endpoint,
Instabox's REST credential). Nothing was moved: the registry indexes today's files.

| id | Name | Looked up in (first wins) | Set writes to |
|---|---|---|---|
| `eve` | `SHEPHRD_EVE_API_KEY`, else `SUBQ_API_KEY` | server env → `~/.shephrd/.env` → `~/.config/shephrd/env` | where it is, else `SUBQ_API_KEY` in `~/.shephrd/.env` |
| `claude-token` | `CLAUDE_CODE_OAUTH_TOKEN` | same | where it is, else `~/.config/shephrd/env` |
| `orchestrator-token` | `SHEPHRD_ORCHESTRATOR_AUTH_TOKEN` | server env → `orchestrator-model.json` `token` → env files | `orchestrator-model.json` |
| `composio` | `COMPOSIO_API_KEY` | server env → `composio.json` `apiKey` → env files | `composio.json` |
| `openai` | `OPENAI_API_KEY` | server env → env files | `~/.shephrd/.env` |
| `instabox-api-key` | `INSTABOX_API_KEY` | server env → env files | `~/.shephrd/.env` |
| `instabox-login` | — | `~/.config/instabox/credentials.json` | (sign in from Settings → Instabox) |
| `instabox-secret-claude`, `instabox-secret-github` | the Instabox Secret names | `instabox secrets ls` | Claude: `instabox secrets set` (as `PUT /api/instabox/claude`); GitHub: Settings → Instabox |
| `nomac` | — | `~/.nomac/credentials.json` | (sign in from Settings → Setup) |
| `github-cli` | — | gh's `hosts.yml` | never (the user's own `gh auth`) |
| `apns` | `SHEPHRD_APNS_KEY_PATH` | the `.p8` file it names | never (server env) |
| `file-<hash>` | any | a line `request_secret` saved (indexed in `<dataDir>/keys-index.json`, name and path only), or a credential-named line already in either env file | that file |

"Server env" that matches the line in `~/.config/shephrd/env` (systemd's `EnvironmentFile`) is reported as that file and
can be changed there (the server's own `process.env` follows). Any other server-env value is pinned: set and remove
answer 409.

- `GET /api/keys` → `KeysStatus {keys: KeyEntry[], devices: LanDevice[]}`. Each `KeyEntry`: `id`, `title`, `name`,
  `usedBy`, `set` (null = couldn't tell), `hint` (`…abcd`, only for a value of 16+ characters), `location` and `sources`
  (`KeyLocation {kind, label, path}`), `changedAt` (set or removed through Shephrd, else the file's mtime), `breaks`
  (what stops working without it), `actions {set, remove, revoke}`, `revokeNote`, `note`. Never a value.
- `GET /api/keys/phone` → the same with every `hint` null. **The only keys route on the LAN allowlist.**
- `PUT /api/keys/:id` `{value}` → `KeysStatus`. One line, trimmed, ≤ 16 KB. Registered with `redact.ts` first; files are
  written atomically, mode 600. 404 unknown id, 405 not settable here, 409 pinned by the server env.
- `DELETE /api/keys/:id` → `KeysStatus`. Removes it here: the env line, the settings field, or the CLI's sign-in file
  (Instabox, NoMac). Nothing changes at the provider. A lower source (say the env file under a removed app key) then
  shows as the one in effect.
- `POST /api/keys/:id/revoke` `{confirm: true}` → `KeysStatus`. At the provider: `instabox-login` → `instabox logout`;
  `instabox-secret-*` → `instabox secrets rm NAME --yes`. 400 without `confirm`, 405 for any other key, 503 without the
  Instabox CLI.
- Paired devices are revoked with the existing `POST /api/lan/devices/:id/revoke` ("Phone access (LAN)").

A change to `orchestrator-token` or `claude-token` restarts the running Workspace agents (`onKeyChange`); eve restarts on
its own when its key changes. Every write is behind `http/guard.ts`; a phone token reaches only `GET /api/keys/phone`.

### GitHub (add a Workspace from a GitHub repo)

The Add a Workspace sheet's GitHub tab. Owners and repos come from the server's own `gh` login (`gh api …`); Shephrd keeps
no GitHub token, and signing in is not here. Types in `packages/shared/src/github.ts`, code in `server/src/github/`.
Not on the phone's allowlist; full-scope devices (a paired Mac) can use them, with the server's `gh` login. Errors are
`{error}` in plain English. Owner and repo names are checked before they reach argv, a URL or a path, both from the client and from `gh`.

| Method | Path | Does |
|---|---|---|
| GET | `/github/owners` | `GithubOwners` `{status, viewer, owners, codeDir}`. `status`: `signed-in`, `signed-out` or `no-gh` (the GitHub CLI isn't installed). `owners`: the user (`kind: user`) first, then every org from `user/memberships/orgs` (falls back to `user/orgs`) by name. Each org is probed with one `orgs/:org/repos?per_page=1`, so one the login can't list stays in the list with `access` `sso` (SAML; `accessUrl` from `X-GitHub-SSO`, github.com only), `restricted` (third-party app restrictions), `pending` (an invite to accept) or `error`, and a one-line `accessHint`. `codeDir` is where clones go (`SHEPHRD_PROJECTS_DIR`, default `~/Documents/code`). 503 offline. |
| GET | `/github/owners/:owner/repos?q=&page=&perPage=` | `GithubRepoPage`: most recently pushed first, filtered by `q` (every word in the name or description). The owner's list is read whole (at most 1000; `truncated` past that) and cached 60 s. A repo that is already a Workspace here has `workspace` `{state: open \| known, workspaceId, root}` (matched by the root's `origin`). 400 bad owner, 401 signed out, 403 no access, 404 no such owner. |
| POST | `/github/clone` `{fullName}` | 202 `GithubCloneJob`. Clones into `<codeDir>/<repo>` with `POST /workspaces`' `cloneRepo`, over the protocol `gh` is set to. A folder there whose `origin` is the same repo is **reused** (`reused: true`); one holding anything else moves the clone to `<repo>-2`, `-3`… For HTTPS, git asks `gh auth git-credential` for github.com only, over a pipe: no token in argv, the URL, a log or the checkout. Then the Workspace opens as `POST /workspaces` opens one (an already-open one is the answer). One job per repo at a time: a second POST returns the running one. 400 for a name that isn't `owner/repo`, or whose repo starts with a dot or dash. |
| GET | `/github/clone/:id` | The `GithubCloneJob`: `cloning` (`phase` Preparing / Downloading / Unpacking / Checking out files, `percent` 0–100 over the whole clone, 15 min limit) → `opening` → `done` (`workspaceId`) or `failed` (`error`; git's own text only goes to the server log, redacted). A failed clone leaves no folder; one whose Workspace didn't open is kept and named. Jobs live in memory for 30 minutes. 404 for an unknown id. |

All four `/github/*` routes are also on the phone's LAN allowlist (the iPhone's Add project → GitHub tab): the phone sends only an `owner/repo` name, the server builds the URL and folder. `POST /github/clone` also refuses (403) any repo the `gh` login doesn't list under you or one of your orgs.

### PR viewer

The app's native PR viewer: one PR of a Workspace's repo in full, its diff, and full review from the app. Types in
`packages/shared/src/pull-requests.ts` (Swift mirrors in `Wire.swift`), code in `server/src/workspace-agent/pr-review.ts`
(scope, ownership, delivery, routes) and `server/src/github/pr-detail.ts` (`gh` I/O, mapping, cache). Everything goes
through the server's own `gh` login. `?repo=owner/name` picks the repo and defaults to the Workspace's own. A repo that
isn't one of the Workspace's (`scope.ts` `workspaceRepos`) is refused with 403 before `gh` is asked; a Workspace with no
GitHub remote answers 409; an unknown Workspace 404. GitHub's refusals come back with their status (404, 403, 409 for a
merge GitHub won't do, 422 for a bad line or commit) and GitHub's own words in `{error}`.

**Delivery.** Every comment, line comment, reply and review written here is also sent to the Session that owns the PR, so
the user can assign changes from the viewer; `sendToSession: false` posts to GitHub only. The owner is found as the Pull
requests list finds it (`Attention.prSession`: ledger, plans, "Opened PR" records, `betterSource`), else the live or
closed Session on the PR's head branch (never for a fork's PR). A live Session gets the text in its chat, as the user
(`messageLead`, without answering a pending decision); a closed one is reopened as the app's Reopen does
(`reopenSession`) and gets it when its agent is ready (once: a second write while that reopen is under way, or before
the fleet's state lists the new tab, waits for it and goes to that tab; `reopenSession` itself refuses a record that is
being or was already reopened); with no owner, the Workspace agent gets it with a line asking it
to start a Session on the branch. The text: `[PR review from the user on #N] <url>`, then `path:line (SIDE)`, the diff
lines up to that line quoted with `> `, the body, and "Address this on the PR branch, push, and reply on the thread when
done." A review is one message: its verdict, its body and every line comment numbered. An approval is not an assignment: a
plain one (no body, no line comments) is not delivered (`delivered: null`), one with notes goes only to a live Session
(worded "The user approved with this note: …", "change something only if a note above asks for it"), and an approval
never reopens a Session or asks the Workspace agent to start one. A failed delivery never undoes the
GitHub write: `delivered.error` says why. Resolve, unresolve and merge deliver nothing (`delivered: null`).

| Method | Path | Does |
|---|---|---|
| GET | `/workspaces/:id/pull-requests/:number?repo=&fresh=` | → `PullRequestDetail`: header (state, draft, refs, `headSha`, mergeable, `mergeStateStatus`, `reviewDecision`, counts, times in ms epoch), `checks` (`PrCheck[]` from the head commit's status check rollup, ≤ 100) and `checksState`, `files` (`PrFile[]` from REST `pulls/{n}/files`, 100 a page, ≤ 3000; `patch` null with `binary` for a binary file or `tooLarge` when GitHub left it out), `threads` (`PrThread[]`, last 100, each with `isResolved`, `isOutdated`, `line` (null when outdated) / `originalLine`, `side`, `diffHunk`, ≤ 50 comments with `databaseId` for replies), `reviews` and `comments` (last 100 each), `session` (`PrSessionLink`, the owner), `truncated` flags, `viewer` and `viewerCanMerge`. One GraphQL query plus the files; cached 15 s per PR (`fresh=1` skips it), files 10 min per head commit; concurrent reads share one. Also on the LAN. |
| GET | `/workspaces/:id/pull-requests/:number/diff?repo=` | The whole unified diff as `text/x-diff` (`Accept: application/vnd.github.diff`), redacted like JSON bodies, for the web renderer. 413 `PullRequestDiffTooLarge` `{error: 'too_large', message}` when GitHub won't make one (about 300 files or 20,000 lines): render each `PrFile.patch` instead. Also on the LAN. |
| POST | `/workspaces/:id/pull-requests/:number/comments` `PrCommentRequest` `{body, sendToSession?}` | A conversation comment (REST `issues/{n}/comments`). → `PrWriteResult<PrIssueComment>` `{posted, delivered}`. Delivered. |
| POST | `/workspaces/:id/pull-requests/:number/review-comments` `PrInlineCommentRequest` `{path, line, side?, startLine?, startSide?, body, commitId?, sendToSession?}` | One line comment, posted at once (REST `pulls/{n}/comments`, `commit_id` = `commitId` or the head commit last read; a range sends `start_line`/`start_side`; `side` defaults to `RIGHT`). → `PrWriteResult<PrThreadComment>`. Delivered. |
| POST | `/workspaces/:id/pull-requests/:number/review-comments/:commentId/replies` `PrReplyRequest` `{body, sendToSession?}` | A reply in a thread; `commentId` is a thread comment's `databaseId`. → `PrWriteResult<PrThreadComment>`. Delivered, quoting the thread. |
| POST | `/workspaces/:id/pull-requests/:number/reviews` `PrReviewRequest` `{event, body?, comments?, commitId?, sendToSession?}` | Submit a review: `event` `APPROVE` / `REQUEST_CHANGES` / `COMMENT`, with its pending line comments (`PrLineComment[]`, ≤ 100) in the same call (REST `pulls/{n}/reviews`). `COMMENT` and `REQUEST_CHANGES` need a body or a comment. → `PrWriteResult<PrReview>`. Delivered as one message. GitHub refuses a verdict on your own PR (422 "Can not request changes on your own pull request"): when the PR's author is the `gh` login (case-insensitive), or GitHub says so, `APPROVE` and `REQUEST_CHANGES` are posted as a `COMMENT` review whose body leads with **Requested changes:** / **Approved:**, and the answer has `postedAs: "comment"` (`"review"` otherwise; absent from an older server). An own-PR `APPROVE` with no body and no comments is a 400. When GitHub fails for any other reason the text is still delivered to the Session (when `sendToSession` is not false), and the error says so (`… Your text was still sent to the Session, and is kept here to retry.`); the app keeps the text. |
| POST | `/workspaces/:id/pull-requests/:number/threads/:threadId/resolve` | Resolve a thread (GraphQL `resolveReviewThread`; `threadId` is `PrThread.id`). The thread must be one of this PR's (`PullRequestDetail.threads`, read again if the cached read lacks it), else 404 before the mutation. → `PrWriteResult<PrThreadState>`, `delivered: null`. |
| POST | `/workspaces/:id/pull-requests/:number/threads/:threadId/unresolve` | The reverse (`unresolveReviewThread`). |
| POST | `/workspaces/:id/pull-requests/:number/merge` `PrMergeRequest` `{method, deleteBranch?, expectedHeadSha?}` | Merge (`squash` / `merge` / `rebase`, REST `pulls/{n}/merge`) only if the head is still `expectedHeadSha` or the head last read (GitHub answers 409 otherwise). `deleteBranch` then deletes the head branch, never a fork's; its failure is `branchError`, the merge stands. The PR's status is read again at once so cards and lists see it. Branch protection is GitHub's: unlike the card's Merge this is not held to `merge-gate.ts`. → `PrWriteResult<PrMergeResult>`, `delivered: null`. |

Every write drops the cached detail. The writes need `X-Shephrd` (http/guard.ts) like every mutating route, and are not
on the phone's allowlist: they post to GitHub as the server's login and type into Sessions, and the viewer's merge is not
held to the merge gate the phone's card Merge is. Full-scope devices (a paired Mac) can use them.

### PR actions (the Pull requests list's in-place buttons)

A click on a PR row expands it in place with buttons its state picks (`SessionPr.ctas`, `RepoPr.ctas`: `PrCta[]`, server
`workspace-agent/pr-ctas.ts`, pure), then your per-PR pins and hides. The table, first match wins: merged/closed → Open; a
fix under way (recovery.ts) → Open only; draft → Fix conflicts / Fix checks / Mark ready (green, clean) / Open; conflicts
(`mergeable` false or `DIRTY`) → **Fix conflicts** (a PR with conflicts never offers Merge, even green and approved);
checks failing → Fix checks, Re-run (once per head commit); `BEHIND` → Update branch; changes requested → Address review;
review required → Review; checks running or branch rules → Open; ready (`readyBlocker` null) → **Merge** (+ Review when it
has none). Close joins a draft quiet 14 days or any open PR quiet 30 (`closeEligible`, by `updatedAt`). Open on GitHub is
always last. Merge and Close carry a `confirm` line. A pinned button the state forbids comes greyed with `disabled` (why).
`open` and `open-github` are the app's own; every other button is the route below, and **each click is checked again
against the PR as read then** (`actionBlocker`): a button the state no longer allows is 409 with the reason, whatever the
app showed. Code: `workspace-agent/pr-actions.ts` (service, routes), `Attention.mergeListPr` / `fixListPr` /
`refreshPrs` / `ctaFacts` (attention.ts), GitHub writes in `github/pr-detail.ts` (`close`, `updateBranch`, `markReady`,
`rerunFailed`). Scope like the viewer (`?repo=`, 403 outside the Workspace's repo). Not on the LAN allowlist.

| Method | Path | Does |
|---|---|---|
| POST | `/workspaces/:id/pull-requests/:number/actions` `PrActionRequest` `{action, expectedHeadSha?}` | Runs one button → `PrActionResult` `{ok, action, message, pr, sentTo?}` (`message` one plain line: "Merged #519 into main.", "Closed #491 (draft, inactive 21d). Its branch is kept."; `pr` read again and pushed to cards and lists). `merge`: re-read now, refused unless `mergeBlocker` is null and the head is still `expectedHeadSha`, then `gh pr merge --squash` (`SHEPHRD_MERGE_METHOD`) and every card with it clears; your click is the go-ahead, nothing else merges here. `close`: a comment with the reason, then closed; the branch is kept, the ledger records it. `fix-conflicts` / `fix-checks` / `address-review`: the owning Session through recovery.ts (code `conflicts` / `checks-failing` / `changes-requested`; a closed Session is reopened, one claim per PR); 409 with no Session. `update-branch`: REST `update-branch` pinned to the head; a live owner is told to `git pull`. `rerun`: the failed GitHub Actions runs of the head commit (`rerun-failed-jobs`), once per head. `mark-ready`: GraphQL `markPullRequestReadyForReview`. `review`: the Workspace agent is asked to start one reviewer Session that posts a GitHub review (never merges); one at a time per PR (2 h). 400 an unknown action, `open`/`open-github`, a bad sha; 409 the state doesn't allow it (the reason), the head moved, or GitHub refused (its words); 502 the PR couldn't be read. |
| PUT | `/workspaces/:id/pull-requests/:number/ctas` `PrCtaPrefs` `{pinned, hidden}` | Your per-PR pins and hides (`pr_cta_prefs`; empty lists delete them) → `{prefs, ctas}`, the row's buttons now. 400 an unknown button id. |
| POST | `/workspaces/:id/pull-requests/refresh` | The PRs section's refresh button: the repo's PR lists (`gh pr list`, past the 60 s cache) and each listed open PR (`prInfo(url, 0)`, six at a time) read again, cards updated → `PrRefreshResult` `{prs: WorkspacePrs, fresh}`. One read per Workspace at a time (a second click joins it); one under 20 s old is reused (`fresh: false`). 404 for an unknown Workspace. |

### The PR-ready routine (keeps Session PRs ready to merge; never merges)

A built-in check per Workspace (`Reminder.builtin: 'pr-ready'`, "PR-ready check", `every 30m`; pause or reschedule it like
the health check, `PATCH /reminders/:id`), plus a run 15 s after any PR in the Workspace's repo merges (every other PR's
base moved; at most every 5 min) and on the PRs section's refresh (`POST …/pull-requests/refresh`). Code:
`server/src/workspace-agent/pr-sweep.ts`. Only PRs a Session here raised (`WorkspacePrs.prs`) are acted on; a human's PR
only gets its row's buttons. Per open PR, first match (`decidePr`, pure): a fix under way or an escalated one → nothing;
a draft quiet 14 days whose Session is closed or gone → **closed** (a comment says why, the branch is kept, the ledger
records it, and a `system:pr-closed:<ws>` card names it for 3 days); **conflicts** (`mergeable` false or `DIRTY`; a PR
with conflicts is never ready) → its Session resolves them (recovery.ts `conflicts`; the prompt says a product or scope
choice is reported `blocked` with choices, which is the user's decision card; done only when GitHub says MERGEABLE);
`mergeable` unknown → wait (a fresh read after two); checks failing → their failed Actions runs re-run once per head
commit, then the Session fixes them; `BEHIND` → Update branch on GitHub (the live Session is told to pull); refused →
the Session updates it (`behind`); anything else → nothing (Merge is the user's button). A tick never fans out
(`planTick`): one message per owning Session (its PRs claimed with `hold`, sent by `Recovery.dispatchBatch`), at most
`MAX_AUTO` (3) fixes under way per Workspace, one closed Session reopened, one Session-less PR handed to the Workspace
agent (once a day per PR), five GitHub writes; the rest waits for the next tick. It spawns no Session. When it did
something the Workspace agent gets one `[reminder] PR-ready check: …` (ending "Merging stays the user's"); otherwise
it is silent and the reminder's `lastResult` says what it checked. A fix it started that fails goes to the Workspace
agent, not to Needs you (recovery.ts `escalate` for `action: 'sweep'`), unless the Session raised a decision card. Each
row's `sweep` line says what is under way or what was done (6 h).

**Actions infra failures** (`actions-infra.ts`): when a PR's checks fail, the routine reads the head commit's check runs
(`PrGithub.checkRunFacts`: `GET commits/{sha}/check-runs` plus the annotations of failed runs). A run with conclusion
`startup_failure`, or an annotation saying the job was never started ("recent account payments have failed or your
spending limit needs to be increased", "no hosted runners are available", a runner not available) is an **infra**
failure, not code: that PR is not re-run and its Session is not sent "fix the checks". One informational Needs-you card
per GitHub **owner** (`system:actions-infra:<owner>`, on the first Workspace, deduped across PRs, repos and Workspaces)
says Actions can't start jobs and links `https://github.com/organizations/<owner>/settings/billing/summary`. While it is
up the routine also reads the owner's other PRs; the card clears as soon as one of their check runs really runs
(in progress, or finished with a conclusion that isn't `startup_failure`), after which failing checks behave as above again.
Only runs of the GitHub Actions app (`github-actions`) are judged: another app's check (Vercel…) neither raises nor
clears the card. Matching is `startup_failure` first, then an annotation that says the job was "not started" ("The job was not started because recent account payments have failed or your spending limit needs to be increased", no hosted runners, runner unavailable); billing or runner words alone, as in a test's failure message, stay a code failure; a billing annotation is quoted
over the generic startup line. A PR with an infra failure **and** a real code failure still takes the code path (rerun,
then the Session) next to the card. The automatic recovery in `attention.ts` (the card's own "checks failing" dispatch)
goes through the same read (`probePr`) and the same blocked check, so it can't send what the routine wouldn't. A card nobody refreshed for 48 h is dropped. **Blocked is final for a head**: once a Session reports `blocked` on a
recovery (`attention_blocked`: PR, code, head; a report with no known head records nothing), the routine never sends the same recovery for that head again; a new push
is a new question, and the user's Fix button is not affected.

**Reviews** (`review-triage.ts`): on a PR with nothing else to do whose `reviewDecision` or `updatedAt` changed (at
most 3 a tick), the routine reads its reviews and open threads (`PrGithub.reviews`, one small GraphQL query) and takes
each new changes request, or comment-only review with an open thread. It skips the author's own, approvals and
dismissed ones, and reviews posted from the in-app viewer (that path delivers them itself). One Haiku verdict per
review: **fix** (anything unreadable is a fix) goes to the owning Session in its one message as recovery code
`changes-requested` with the threads quoted (done when the Session pushed past the head it started from, or the
reviewer cleared it); **decision** (a product or scope call) becomes a Needs-you decision card (`recordDecision`) whose
pick goes to the Session's chat, and the Session is told to leave that part until it comes. Each review is handled once
(`pr_review_triage`, by review id); a fix deferred by a busy Session is sent later without a second model call. While the routine is on, the health check leaves PR
conflicts and failing checks to it (`SessionFacts.prRoutine`), and neither suggests merging a green PR without the
user's go-ahead.

## PA (one global chat, reachable from any Workspace)

| Method | Path | Does |
|---|---|---|
| GET | `/pa` | `PaChat`: the PA's chat and its `PaStatus`. |
| POST | `/pa/messages` `{text, workspaceId?, via?}` | The stored user message; the reply streams over SSE (`pa-status`, messages). `via: 'group-chat'` when typed in that Workspace's Group chat. Turns queue while the PA is busy; nothing is dropped. 400 for empty text. |
| PUT | `/pa/settings` `PaSettings` `{agent: 'claude'\|'codex'\|'devin'\|null, model}` | The new `PaStatus`. 409 while a turn is in flight or queued. |
| POST | `/pa/cancel` | `{ok}`: stops the PA's turn. |
| GET/POST | `/pa/tools/*` | The PA's own tools, reached through its stdio MCP server (`server/src/pa/mcp.ts`): `GET agents?workspaceId=`, `GET pane?paneId=\|orchestrator=&lines=`, `POST message {orchestrator, text, agent?}`, `POST revive {orchestrator}` (409 while its Lead agent is blocked on a prompt), `POST update {orchestrator, kind, text, detail?}`. Sends are announced in the Group chat. Code: `server/src/pa/tools.ts`. |

## Workspace agent (headless, one per Workspace)

| Method | Path | Does |
|---|---|---|
| GET | `/workspaces/:id/agent` | `{agent: WorkspaceAgentState, paneId: "agent:<id>", content: ChannelContent}`. `content` pages like `/agents/:paneId/content` (`?limit=&before=`, `content.page`); acks are worked out on the whole thread, then paged. |
| POST | `/workspaces/:id/agent/messages` `{text, attachments?, clientId?}` | Sends your message (starts the agent on first use). `clientId` (`WorkspaceAgentMessageRequest`): the app's own id for the message, sent again on Retry; a repeat answers `{ok, duplicate: true, agent}` without sending when the message is in the agent's chat or the agent still has messages queued, and is sent again when it never arrived (Claude Code can drop a prompt its `UserPromptSubmit` hook timed out on). Ids are kept an hour, in memory. `attachments` (`WorkspaceAgentMessageRequest`, at most 5) are `UploadedImage.path`s from this Workspace's uploads (below); the agent gets the text, a blank line, then each absolute path on its own line, which Claude Code reads and the chats draw inline. Any other path → 400. `text` may be empty when there are attachments. Live: SSE `workspace-agent` and `messages` for pane `agent:<id>`. `WorkspaceAgentState.queued` is the count of inputs in its inbox (the one in flight included) and `queue` lists them in the order the server expects them to run (`QueuedInput` `{id, kind: message\|report\|reminder\|supervisor\|prodwatch, text, at, joined?}`; `text` redacted and cut to 400 characters; only the first 50 are listed, so `queued` may be larger and the ones left out are the newest). That order is arrival order, except that on the Claude (SDK) and eve harnesses your message is listed ahead of the reports still waiting, as it runs before them. It is a best guess, not a promise: the harness can fold a message into the running turn or batch inputs, so no entry is marked as the one in flight. `joined: true` (eve only, absent otherwise) marks a message of yours that was steered into the turn that is running: it stays listed and counted until that turn ends, and leaves with it. On eve and acpx an entry leaves when that very input settles and `status` stays `working` while any is left; on the SDK, which doesn't say what a turn's end covered, the oldest leaves. When the harness process dies, the inputs it held leave the list (`queued` too). Read-only: the inbox can't take an input back. The Mac chat's "· N queued" opens it. A message that answers one of the agent's decision cards (a quick reply `Re: … (approval ask:<id>) — <choice>`, or exactly one choice typed out) also resolves that card (see "Chat cards"). |
| POST | `/workspaces/:id/uploads` | An image, or a large text paste, for a message (see "Chat attachments"). Raw body, `Content-Type` `image/png`, `image/jpeg`, `image/heic`, `image/webp`, `application/pdf` or `text/plain` → `UploadedImage` `{id, path, url, contentType, bytes, width, height}`. Also on the LAN. |
| POST | `/workspaces/:id/agent/approval` `{approvalId, key}` | Answers `agent.approval`. 409 when no longer open. |
| POST | `/workspaces/:id/agent/interrupt` | Stops the current turn (`{ok: true}`, also when none is running). No body. 404 for an unknown Workspace. Also on the phone's LAN allowlist. |
| GET | `/orchestrator/model` | `OrchestratorModelStatus`: which Anthropic Messages-compatible endpoint and model every Workspace agent runs on (see "Orchestrator model" below), plus `tokenSource` and `envOverrides` — never the token itself. |
| PUT | `/orchestrator/model` `OrchestratorModelUpdate` `{baseUrl?, model?, token?}` | A PATCH: each field absent keeps it, `null` clears it, a string sets it → the new `OrchestratorModelStatus`. 400 for a bad body; 409 when a patched field comes from `SHEPHRD_ORCHESTRATOR_*` in the server env or `~/.shephrd/.env`. On save, every running Workspace agent is stopped; each resumes its session on the new settings with its next message. |
| GET | `/orchestrator/harness` | `OrchestratorHarnessStatus`: which driver and harness every Workspace agent runs on — `sdk` (the embedded Claude Agent SDK, always and only for Claude, the default) or `acpx` driving `codex`/`devin`, plus the optional model override (acpx `--model`, or the Claude SDK model; an endpoint model still wins on the SDK) and, for eve, `defaultModel` (docs/plans/orchestrator-harness.md). Or `eve`: Vercel eve (`eve-agent/`) on an OpenAI-compatible model, SubQ by default, `model` its model id; choosing it leaves the primary Session harness alone. |
| POST | `/sessions/:id/migrate` `{harness: claude\|codex\|devin}` | Queues moving a local Session to another harness (202). 409 for cloud Sessions and other harnesses. `GET /session-migrations` lists the jobs, `GET /sessions/:id/migrations` a Session's saved handoffs |
| GET | `/orchestrator/models` | `OrchestratorModelList` `{driver, harness, models: [{id, name?, description?}]}`: the models the harness in effect reports, asked of the harness itself (the Claude Agent SDK's `supportedModels()` on a running Workspace agent; kept a minute). Empty when it can't say or no agent runs; the Mac then shows a text field. Not on the LAN allowlist. |
| POST | `/orchestrator/revert` | One-click Revert: the earlier good orchestrator config (kept when a newer one ran its first good turn) comes back and the Workspace agents switch onto it. 409 when there is none. Never automatic; the Mac offers it when the agent errors on a config that had replaced a working one (`AgentConfigState.revertable`). |
| GET | `/agent-config` | `AgentConfigReport`: the local Sessions not on the primary harness (`outdated` / `queued` / `switching` / `failed`, busy flag, failure reason), the target harness and the `autoMoveSessions` opt-in. Derived on each read. Cloud Sessions and Workers are not listed. |
| POST | `/agent-config/apply` `{sessionIds?}` | Queue the named (default: every outdated or failed) Sessions through the migration queue: each moves when idle, never mid-turn. 202 `{queued}`. 409 when the primary is OpenCode. |
| POST | `/agent-config/cancel` `{sessionId}` | Take a queued move back → `{cancelled}`. |
| PUT | `/agent-config/settings` `{autoMoveSessions}` | The opt-in to move outdated Sessions without a click (off by default); turning it on queues them now. → `AgentConfigReport`. |
| PUT | `/orchestrator/harness` `OrchestratorHarnessUpdate` `{driver?, harness?, model?}` | A PATCH: each field absent keeps it, `null` clears it back to the default → the new `OrchestratorHarnessStatus`. 400 for a bad body. The config is checked first (`config-preflight.ts`): a missing `codex`/`devin` CLI or an eve with no key answers **422** `{error, check}` and nothing is written or stopped. On save, every running Workspace agent switches at the end of its turn (`reconfigure()`: no queued input and no open approval; `WorkspaceAgentState.config` says `switching`, what it waits on, and `stalled` after 10 minutes, never forced); it starts on the new driver with the conversation handed over — native session ids don't port across harnesses (the ledger's `workspace_agents.driver` keys sessions per driver so one is never resumed on the wrong one). A config that fails before its first good turn is replaced by the last good one (`config.phase: failed`). Setting `claude`, `codex` or `devin` also makes it the primary harness (`HarnessSettings.orchestrator`); `eve` does not. `{driver: null, harness: null, model: null}` means "run on the primary agent" (how the Mac's Settings → General leaves eve): the Workspace agents inherit the primary and the primary is not written. |
| GET | `/workspaces/:id/agent/tools` | The Workspace agent's tool catalog (`{tools: [{name, description, inputSchema}]}`, JSON Schemas converted from the zod shapes): the stdio MCP server (mcp-stdio.ts) the acpx backend points its harness at fetches it here, so it never drifts from orchestrator-tools.ts. |
| POST | `/workspaces/:id/agent/tools/call` `{name, arguments}` | One orchestrator tool call through the live agent's in-process context, for the same stdio bridge → `{result}` in the MCP shape (`content`/`isError`; validation failures are tool error results the model reads, never a thrown error). 404 for an unknown tool name. |
| GET | `/workspaces/:id/agent/eve/context` | For the eve process only (`X-Shephrd-Eve` must be the secret `eve/runtime.ts` gave it this run, else 403): `{instructions, cwd}`, the eve driver's system prompt (the other drivers' `buildSystemPrompt`, plus the run_command shell rule) and the Workspace folder. 409 when the Workspace has no folder. |
| GET | `/workspaces/:id/requests?limit=` | Ledger: `RequestRecord[]` (request ↔ sessions ↔ PRs), newest first. |
| GET | `/workspaces/:id/plans?status=&limit=` | Plan registry: `PlanRecord[]` (request, artifact/path, tickets, status `draft`/`approved`/`dispatched`/`done`), newest first. A request's intake decision is `RequestRecord.triage`. A `planned` request's `pr` Session keeps outcome `pr` and gets `RequestRecord.planFirst` (`spawn_session` returns `planFirst: true`): its plan is an intermediate approval, and `POST /attention/outcome` `approve` sends "approved, build it now" into that Session instead of closing it (done = its PR merges). An explicit `plan` outcome still closes on approval. |
| GET | `/recall?q=&workspaceId=&limit=` | Local long-term memory search (hybrid keyword + vector, recency and importance weighted; server `memory/`): `MemoryHit[]` (`kind` includes the distilled `preference` / `decision` / `fact` / `outcome`; optional `importance`). Without `workspaceId`, every Workspace. |
| GET | `/memory?workspaceId=&kind=&q=&limit=&before=&stale=` | What long-term memory holds, newest first: `MemoryPage`. See "Memory list" below. Not on the phone's allowlist. |
| DELETE | `/memory/:id` | Forgets one memory for good: `{removed: number[]}`. See "Memory list" below. Not on the phone's allowlist. |
| GET | `/workspaces/:id/attention` | "Needs you": `AttentionItem[]` for that one Workspace (404 for an unknown id). Live: SSE `attention` `{workspaceId, items}`. Also on the LAN (read-only). Every card's `orchestratorId` / `paneId` is checked against the live fleet when it is served and pushed: never a closed tab or a pane that is gone; see "Keeping Needs you current" below. |
| GET | `/attention/summary` | Everything waiting on the user across Workspaces in one answer, for the widgets: `AttentionSummary` `{generatedAt, total, workspaces: [{id, name, count, newestAt}], items: [{id, workspaceId, workspaceName, kind, verb, title, at, quick?}]}` (`server/src/workspace-agent/summary.ts`). Built from the same lists the app's badge adds up (every Workspace's `attention.list`, the idea cards, the Supervisor's cards), so `total` equals the badge; `workspaces` has one row per scope with something waiting (`ideas` and `supervisor` included), newest first, and its counts add up to `total`; `items` is newest first, at most 12. `verb`: `merge` (a PR card that offers Merge), `review` (other PRs, plans, ops results), `answer` (an approval or blocked card), `read` (the rest); `quick: {decision: "acknowledge"}` when the card has a one-tap "Got it". `title` is redacted and cut to 80 characters; no summary, body, media, secret or prompt text goes out. Carries a strong `ETag` over the answer without `generatedAt`: send it back as `If-None-Match` for a `304` while nothing changed. Read-only; also on the LAN (phone scope; a revoked device gets 401). |
| POST | `/attention/dismiss` `{id}` | Dismiss an item (it returns if the thing behind it changes). Gone from the list (and pushed) at once. |
| POST | `/attention/snooze` `{id, until}` | Snooze a card (`AttentionSnoozeRequest`; `until` in epoch ms, in the future, at most 30 days out). It leaves the list at once, so it is out of badges and pushes, and is listed in the SSE `attention` event's `snoozed` (each with `snooze {until, at}`). Snoozing a snoozed card changes its time. It comes back when `until` passes, or early when the thing behind it changes: you message the Session, a new question or delivery, other choices on a decision, or its PR's state, checks or review decision change. A Session's report or the Workspace agent's / Shephrd's own messages to it (recovery, liveness) do not wake it, and a decision reworded or updated in place (`updates`) keeps its snooze. A card re-raised under a new id (a re-asked decision that supersedes it, a retried prompt of the same Session) takes over the snooze. A woken card notifies once and carries `woke: true` ("New") while it shows. Stored in SQLite (`attention_snoozed`), so it survives a restart. → `AttentionSnoozeResult` `{ok, snooze}`; 400 for a bad `until`, 404 for no such card. Also on the LAN. |
| POST | `/attention/unsnooze` `{id}` | Bring a snoozed card back now. The event that pushes it names it in `quiet`, so no notification is sent. → `{ok, snooze: null}`; 404 when it isn't snoozed. Also on the LAN. |
| GET | `/workspaces/:id/attention/cleared` | That Workspace's cleared cards, newest first (`AttentionCleared[]`: `{id, workspaceId, kind, title, label, reason, prs, orchestratorId, requestId, at}`): the "Cleared (n)" history under Needs you. Live through SSE `attention` `cleared`. Read-only. Also on the LAN. |
| GET | `/workspaces/:id/attention/recovering` | That Workspace's cards an agent is fixing, or that wait on checks (`AttentionItem[]`, each with `recovery`): the "Agents fixing (n)" row under Needs you. See "Agent recovery". Live through SSE `attention` `recovering`. Read-only. Also on the LAN. |
| GET | `/workspaces/:id/attention/snoozed` | That Workspace's snoozed cards, soonest to wake first (`AttentionItem[]`, each with `snooze`): the "Snoozed (n)" row at the bottom of Needs you. Live through SSE `attention` `snoozed`. Also on the LAN. |
| GET | `/attention/pr-status?id=` | A card with a PR came into view (or the app came to the front): → `AttentionPrStatus` `{item}`, the card with its PR read again when the last read is older than 15 s (`gh pr view`: state, draft, `mergeable`, `mergeStateStatus`, checks). One `gh` call per PR at a time, however many apps ask. Every card with that PR is updated and each list that changed is pushed as SSE `attention`, so other open apps refresh too. A PR that merged or closed elsewhere clears its card by itself (see "Cleared cards"): the answer is the card read as merged or closed, and the pushed list no longer has it. Only a live prompt's card is kept as "✓ Merged" / "Closed" (`mergeBlocker`, `actions` with `dismiss`) until dismissed (24 h at most). `id` is the card id (a query parameter: card ids hold `:` and `/`). 404 for no such card, 400 for a card without a PR, 403 for a PR outside the Workspace's repo. Also on the LAN. |
| GET | `/workspaces/:id/pull-requests` | The Pull requests list: → `WorkspacePrs` `{workspaceId, prs: SessionPr[], repoPrs?: RepoPr[], repoPrsPending?: boolean}`. `repoPrs` is the rest of the repo, never a PR in `prs`: every other open PR (drafts too, newest update first, ≤ 60), then every other PR merged or closed in the last 14 days (newest first, ≤ 100, with `mergedAt` / `closedAt`). It comes from the server's `gh pr list` cache (60 s; a stale entry is served and refreshed in the background; a failed read keeps the last good list and backs off 30 s doubling to 10 min), so a cold read never holds up this answer: `repoPrsPending: true` (and `repoPrs` empty) until the first read lands, and the apps ask again a few seconds later. Empty when the repo is unknown. A renamed or transferred repo is read once, under the name `gh` resolved it to, and each row's `repo` is the one in its URL, so no PR is listed twice. `prs` is every PR the Workspace's Sessions and their Workers raised, open or merged, at most 40, plus any repo PR whose head branch is a tracked Session's (tagged with that Session). Sources are ownership only: the request ledger (closed Sessions too), each live Session's plan, and the harness's "Opened PR" records in its lead transcript and its Workers'; a PR link a Session only prints (one it reviews or merges) is not a source, and where two sources claim a PR the one with the "Opened PR" record wins. Only PRs in the Workspace's repo. Each carries `state` (`open` / `draft` / `merged` / `closed`), `ready` (Merge would go through: clean, checks green, reviewed, up to date) with `blocker` when not, the raising `session` (and `worker`), `mergedAt`. Order: ready, then blocked open, then settled, newest first. GitHub is read through `prInfo`'s cache (open ≤ 90 s; merged or closed ≤ 10 min for this list only, cards and auto-close still read a settled PR after 90 s), six `gh pr view` at a time. Also on the LAN. |
| GET | `/workspaces/:id/todos` | The Workspace's combined todo list: → `WorkspaceTodos` `{workspaceId, needsYou: WorkspaceTodoNeeds[], sessions: WorkspaceTodoGroup[]}`. `needsYou` is the open Needs-you cards (`attention.list`, the same cards: `id` is the `AttentionItem.id`, so answering one anywhere clears its row; newest first, with `kind`, `title`, `orchestratorId` and its `pr`). `sessions` is every live, un-archived Session with a todo list, newest Session first (by its first todo; the Orchestrator has no start time): `{orchestratorId, name, items, done, prs}`, `items` the open ones (in progress, then pending; a subtask right after its parent, or on its own with `parentId` null when the parent is not in the same list), `done` the finished ones for a "Done (N)" fold (declined ones are left out), `prs` the PRs the Session raised. An item whose title names `#123` or a PR link (matched by URL) carries that PR as `pr`. The iPhone's Todo page draws `sessions` only: its cards come from the live `attention` feed. A PR is `TodoPr` `{number, url, state: open/draft/merged/closed, checks}`, read from the Pull requests list (`workspacePrs`: cached `prInfo`, no GitHub poll of its own; if it fails the list answers without PRs). 404 for an unknown Workspace. Also on the LAN (read-only). |
| POST | `/attention/fix` `{id, problem}` | "Fix conflicts" (`problem: conflicts`) / "Fix checks" (`checks`) on a card with a PR: its Session is sent a fixed message naming the PR (conflicts: bring `origin/<base>` in, resolve, re-run lint and tests, push, report when MERGEABLE; checks: fix them, push, report when green). A closed Session is reopened first (same conversation and worktree) and gets it once its agent is ready. The Workspace agent is told. → `AttentionFixResult` `{ok, sentTo, reopened}`; Starts a recovery ("Agent recovery"): pressing it again while a Session is on that PR sends nothing. 409 when the PR is already merged/closed or there is no Session to ask, 403 outside the Workspace's repo. Also on the LAN. |
| POST | `/attention/pr-dismiss` `{id}` | Dismiss a card whose PR is merged or closed, an agent's feedback card (`report`, `feedback:<id>`), or a `system:` card (e.g. `system:nomac-low`), and only those (400 for any other). The phone's Dismiss for "✓ Merged" / "Closed" and feedback cards; the Mac uses `/attention/dismiss`. Recorded like any dismissal: it stays gone until something new happens on it. Also on the LAN. |
| POST | `/attention/outcome` `{id, decision, note?}` | Decide on a delivered plan/ops/answer card (`OutcomeDecisionRequest`; `id` is `outcome:<requestId>`). `decision`: `approve` / `request-changes` (plan; `note` required), `done` / `retry` (ops), `acknowledge` (answer). An ops delivery that carries a `command` (a step the Session wasn't allowed to do) offers `approve-step` (primary) / `not-now` / `done` instead: `approve-step` is an explicit, logged approval (`RequestRecord.decision` `{kind, at, by: 'user'}`, an `approved` entry in Cleared history with the command) sent to the asking Session as `[shephrd approval] …` with the exact command, or, when that Session is closed, as a turn to the Workspace agent; the request stays in progress. `not-now` runs nothing, closes the request and is logged (`declined`). Nothing runs on the server. Records `RequestRecord.decision`, sends `request-changes` / `retry` with the note to the Session (or tells the Workspace agent to reopen it when its tab is gone), and reports the decision to the Workspace agent. → `{ok, decision, sentTo}`; 400 for a decision the outcome doesn't take, 404 for no delivered outcome. Also on the LAN. |
| GET | `/media?path=<absolute or ~/ path>` | One local image or video (png, jpg, gif, webp, heic, mp4, m4v, mov, webm), served with its type, `nosniff` and a sandbox CSP; Range requests work. Only when its real path (symlinks resolved) is a regular file under the data dir (Session worktrees are in `<dataDir>/worktrees`) or a `/tmp/claude-*` scratch dir, or an image (never a video) under a Session worktree root or a screenshot folder Sessions link (`~/.herdr/worktrees`, `~/.shephrd/worktrees`, `~/Downloads`, `~/Library/Application Support/CleanShot/media`; `media.ts` `imageRoots`), else 404 (`server/src/media/media.ts`). Reusable by any feature that shows local media (Needs-you cards, chat). Also on the LAN (read-only). |
| POST | `/attention/merge` `{id, url?, anyway?}` | `gh pr merge --squash` the card's PR (you clicked Merge, then Confirm). Any card with a `pr`: a PR card, a Session's blocked or done card, or a chat decision/answer whose refs name a PR in this repo (`AttentionItem.pr`). `url`, when sent, must be that card's PR (400 otherwise), so a confirm never merges a different PR than it showed. The PR is re-read first and refused when it is a draft, closed, conflicting or failing checks (`mergeBlocker`, merge-gate.ts); `anyway: true` (the card's "Merge anyway", offered when `AttentionItem.mergeInfra`) is the user's approval of this PR at the head the card showed (recorded in `merge_approvals`, merge-approvals.ts) and then goes through the same gate as `merge_pr` (`mayPassInfraFailures`: every failing check is an Actions job that never started, nothing pending, mergeable, no missing review); the merge is pinned with `--match-head-commit`, and the squash body and a PR comment record it. A head that moved since the card, or anything else failing, is 400 with the gate's plain reason; every other blocker stays a refusal. `already merged` is a success (also when `gh` fails because it merged meanwhile). A refusal or a `gh` failure is 400 `AttentionMergeError` `{error, detail, item}`: `error` is one short plain line ("Can't merge: it conflicts with main.", `friendlyMergeError`), `detail` is what `gh` said without the command line (Details only, never on the card itself), and `item` is the card with its PR read again right away (pushed too). Every card that carried the PR is cleared at once into the history ("Cleared cards"), whether merged here or elsewhere; a card that covers other PRs still open stays, carrying the next one. Refused when the PR is not in the Workspace's own repo (`scope.ts`; a Workspace with no GitHub remote owns no PR). Afterwards a chat answer card is acknowledged and a decision card answered (its choice that says merge, else `reply`), and the Workspace agent is told; other cards go on the next rebuild, and the Session auto-closes as any merged one does. → `{ok, output}`. Also on the LAN. |

**`merge_pr` past Actions start-up failures.** `merge_pr` refuses a PR whose checks fail, except when ALL hold: (a) the user picked an explicit positive merge choice ("Merge", "Merge #14", "Merge anyway", "Apply … and merge PR #14 for me"; any negation such as "Don't merge" never counts) on a decision card that names exactly that one PR, which recorded an approval for that repo, PR number and the head SHA the card showed (`merge_approvals` + `merge_card_heads`, merge-approvals.ts; refused if the PR cache disagrees; valid 24 h; `merge_pr` takes no approval argument); (b) every failing check run is a `github-actions` job that never started: billing/runner evidence in its annotations AND (`startup_failure` or zero executed steps). A job that ran steps and failed is code however its annotation reads; a `startup_failure` without billing/runner evidence (an invalid workflow file) refuses; no failing check lacks a run; (c) nothing pending, no `REVIEW_REQUIRED`/`CHANGES_REQUESTED`, merge state CLEAN, UNSTABLE or HAS_HOOKS; (d) `mergeable` true. A head commit that moved after the approval voids it ("ask the user again"), and the merge itself is pinned with `gh pr merge --match-head-commit <sha>`. The ledger note and PR comment are written after the merge and only logged if they fail. Any real failure, or a mix, refuses as before. The PR head is re-read at merge time. On success the squash commit body and a PR comment name who approved, on which card, and which checks were treated as infra and why; the same text is a memory note. Cards whose checks fail only for this reason start their summary with "CI did not run (Actions billing block); local results: …" (the Session's reported test evidence, or "none reported"). The card's own Merge anyway button (#640, `POST /attention/merge` `anyway`) is a separate path where the user's press is the approval.
| GET | `/standups[?workspaceId=]` | The Overview page's standups: `Standup[]`, **one per project** (Workspace folder) that has live agents (its Workspace agent, once started, and each live Project/Session) or ledger requests touched in the last 24 h, across every Workspace (or one; 404 for an unknown id), waiting-on-you first, then most recently active. Each card is written about the project as a whole, not per Session: `done` (since the last standup, i.e. the last 24 h: merged PRs and delivered work), `doing`, `blocked` (needs you / blocked), `next` (all string lists, any may be empty), plus `needsYou`, `agents` (how many it was built from), `prs` (only the Workspace's own repo), `lastActiveAt`, `generatedAt`, `source` (`model` / `facts`). Built from the facts of every agent in the Workspace (plan todos and their `completedAt`, queued todos, reports, PRs, Needs you, activity, the last reply) plus the Workspace's ledger requests (so a Session that merged and closed still counts), and summarised by **one Haiku turn per Workspace**; cached per Workspace by a fingerprint of those facts and rewritten only when they change (at most every 2 min) or every 30 min. The request waits up to 8 s for rewrites, then answers with the stale or facts-only words; a finished rewrite goes out as SSE `standups` `{workspaceId, standups: [card]}`. A failed model call stores a facts-only card (`source: 'facts'`). Scoped: a Workspace's card uses only its own agents, requests and repo. Secrets are redacted (`redact.ts`) in the facts, the model's prompt and every card served. Also on the LAN (read-only). |
| GET | `/prs?url=<pr url>&url=…` | PR status for the chat's PR cards and chips: `AttentionPr[]` (title, repo, state, `checks` + `checkCounts`, `mergeable`, `reviewDecision`, `head` → `base`, +/−, author, `updatedAt`). Answered from the same cached `gh pr view` (90 s) the Needs-you feed refreshes every minute, so it never polls GitHub on its own. Only `https://github.com/<owner>/<repo>/pull/<n>` URLs are read (max 20); unknown or unreadable PRs are left out. |
| POST | `/mcp/report` `{status, summary, headline?, needs?, question?, choices?}` | Session-side: report to the Workspace agent (`X-Shephrd-Pane`). `choices` (`DecisionChoiceInput[]`, max 4) with `question` (default `needs`, else `summary`) also records a decision anchored on the Session's pane: a Needs-you card and buttons under its message in its chat (see "Chat cards"); → adds `decision: "ask:<requestId>"`. Bad choices are refused (400) before anything else is saved. `updates?` / `supersedes?` name open cards it replaces (see "One card per piece of work"); a delivery is checked the same way (`supersedes` only). → adds `card` (`CardDedupeResult`: `outcome`, `card`, `superseded`, `related`, `answered`, `notes`, `result`). `status: 'delivered'` hands over a plan/ops/answer outcome (see "Session outcomes"): plus `outcome?`, `artifactId?`, `path?`, `content?`, `link?`, `details?`, `command?`. `headline` (≤ 140 chars, see "Card text") goes on the delivery (`OutcomeDelivery.headline`), or with `choices` on the decision (`ChatCard.headline`). Checked against the Session's declared outcome (400 with what to fix); a `path` or `content` is published as an artifact; stored as `RequestRecord.delivery`. Any status also takes `media` (`MediaInput[]`, max 20): QA screenshots and recordings as a `path` in the agent's checkout or scratch dir (copied into `<dataDir>/media/`) or an `https` `url` (a GitHub image URL there is fetched into the store like a PR body's). They are kept on `RequestRecord.media` and on the delivery. Entries that can't be used are skipped and listed in `mediaSkipped`; the report still goes. Visual proof: a `pr-opened` or `delivered` report from a `pr` Session (feature or bug) with no `media` on it and none on its request from earlier reports is still recorded, but the result adds `warning` asking it to report again with `media` and to embed the same in the PR body (`workspace-agent/visual-proof.ts`). Plan, ops and answer Sessions are exempt. **Ideas panes:** a pane Shephrd started for an idea (stamped `shephrd_idea_job` / `shephrd_idea` for a real idea folder, running in it; no `agent_session` needed) is acknowledged: the idea is re-checked at once and the answer is `{ok, idea, recheck, note}` (`note`: `received; re-checking <stage>`); nothing is recorded. Any other unrecognised pane is 403 whose message says what was checked and what to do. |
| POST | `/mcp/feedback` `{title, details, category?}` | `submit_feedback` (a Project agent or Worker; 403 for the Workspace agent — it triages instead): a problem the caller can't fix itself — stuck in a loop, repeated failures (`stuck` / `failing` / `weird` / `other`, default `other`). Stored (`feedback_reports`), delivered to the Workspace agent at once for triage, and shown to you as an informational `report` "Needs you" card (`feedback:<id>`, actions open/dismiss; dismissable from the phone too, `/attention/pr-dismiss`); the triage verdict joins its summary when it is in. Then the card follows its fix (the ledger request whose Sessions include the triaged `sessionId`): a line on where it is ("Fix: PR #246 open, not merged yet."), and it clears itself into the Cleared history once that request is done or every PR it opened merged, or right away when triaged `invalid` / `duplicate` ("No fix needed"). A dismissal keys on the verdict, so the progress line never brings it back. → `{ok, id, delivered, note}`. 400 without `title` or `details` (capped at 200 / 4,000 chars). The headless Workspace agent records its verdict with its own `triage_feedback` tool (not a route): `valid` with the fix Session it spawned or pointed at the problem, `invalid` / `duplicate` with the reason. |
| POST | `/mcp/answer` `{question, answer, refs?}` | Workspace agent in a herdr tab: `answer_question` (`AnswerQuestionRequest`; 403 for a Project agent or Worker). Records a delivered `answer` request with no Session and its card. → `{ok, requestId, card, refs}`. See "Chat cards". |
| POST | `/mcp/decision` `{question, headline?, context?, choices?, refs?, updates?, supersedes?}` | Workspace agent in a herdr tab: `ask_decision` (`AskDecisionRequest`; at most 4 choices, `recommended` one moved first). A request in `review` and its decision card, after the open cards are checked ("One card per piece of work"): the same work asked again updates its card (`updated: true`). → `{ok, requestId, card, refs, updated?, outcome, superseded, related, answered, notes, result}`. |
| POST | `/mcp/cards/resolve` `{card, reason}` | `resolve_card` (Workspace agent only; 403 for a Project agent or Worker; the headless agent has the same tool): take an open "Needs you" card of the caller's Workspace off the list — any kind (feedback, blocked, delivered, PR, decision, done; visible, snoozed or being recovered). It goes into the Cleared history (`reason: 'resolved'`, `label` "Resolved by the Workspace agent: <reason>", the full reason in `note`, ≤ 300 chars) and is recorded as dismissed, so it stays gone until something new happens on it. Nothing else changes (a decision's request, a Session, a PR). → `{ok, card, label, result}`; 400 without `card` or `reason`, 404 for no such open card in this Workspace. |
| GET | `/mcp/cards` | `list_open_cards` (any level; the caller's Workspace): `{cards: OpenCardSummary[], answered: {card, question, chosen}[]}`. Open "Needs you" cards newest first (`card`, `kind`, `title`, `headline`, `prs` as `#152`, `session`, `requestId`, `choices`, `askedBy`, `at`, `replaceable`) and decisions the user answered in the last two hours. |
| GET | `/mcp/prs?state&author&checks&mergeable&ready&draft&query&limit` | `pr_list` (any level; the caller's Workspace repo): `{repos, total, prs: RepoPr[]}`, every PR in `state` (`open` default, `closed`, `merged`, `all`) filtered by GitHub login `author`, `checks` (`passing`/`failing`/`pending`/`none`), `mergeable` (`false` = conflicts; a PR GitHub hasn't worked out matches neither value), `ready`, `draft`, `query` (title, branch or number), newest update first, `limit` ≤ 100 (50). From one `gh pr list` per repo and state, cached 60 s. 400 on a bad filter value. Read-only; not on the LAN. |
| POST | `/mcp/routines` `{title, prUrl? \| question?, everyMin?, hours?}` | Project agent's `add_routine`: a check on its own Project; when true the Workspace agent is pinged. `{id, everyMin, expiresAt}`. |
| GET | `/workspaces/:id/routines` | `Routine[]`, newest first (active and finished). |
| POST | `/hooks/claude` `{event, tool?, input?, output?, prompt?, message?}` | The shephrd Claude Code plugin's activity hook (`X-Shephrd-Pane`). `{ok, known}`. |
| GET | `/mcp/reports/:id` | `read_report` (Workspace agent only, 403 for any other caller; also mapped for cloud calls): the full stored text of a delivered report within the caller's Workspace by request id (its latest delivery), Session id/pane/label (only that Session's own delivery, kept per Session in `RequestRecord.deliveries`; 404 if it never delivered) or artifact id: `{requestId, request, status, delivery: OutcomeDelivery, decision, truncated, others}`. `summary` and `details` are each stored up to 20,000 characters; longer is cut at a line and ends `[truncated N chars]` (`delivery.truncatedChars`, `truncated: true`). Read from the ledger, so it works after the Session auto-closed and its box was deleted. 404 when nothing was delivered. The `[report]` the Workspace agent gets keeps `details` whole up to 8,000 characters, cut at a line with a `read_report <id>` pointer beyond that; stored `details` hold up to 20,000. A delivered ops/answer Session stays open `SHEPHRD_DELIVERED_GRACE_MS` (default 10 min, 0 = close at once) after it delivered, so follow-up questions still land (the health check says so instead of "close_session it", and a delivered Session whose agent exited reads as delivered, not died); a decision on its card closes it without waiting. |
| GET | `/mcp/recall?q=` | Session-side: recall within the caller's Workspace. |

### Memory list

Settings → Memory on the Mac (server `memory/browse.ts`, `memory/routes.ts`; types `MemoryEntry`, `MemoryPage`, `MemoryDeleteResult`
in `packages/shared/src/shephrd.ts`). Loopback and full-scope devices; a phone gets 404. `GET /recall` stays the semantic search.

**`GET /memory`** → `{entries: [{id, kind, workspaceId, ref, text, ts, stale, folded}], nextBefore, total}`.

- `workspaceId`: that Workspace only; empty (`workspaceId=`) is the global memories; left out, all of them. `kind`: one `MemoryKind`
  (400 for another word). `q`: words that must all be in the text, any part of it, ignoring case for A–Z.
- `limit` default 50, at most 200. `before` is the last page's `nextBefore` (null on the last page): time and id, so ties are neither
  skipped nor repeated and a memory written in between moves nothing. 400 when malformed. `total` counts every match.
- Only active memories. `stale=1` adds the old, never used ones (`stale: true`), which `/recall` still finds; the Mac asks for them.
  Merged ones are never listed: `folded` says how many went into an entry.
- `text` and `ref` are redacted again on the way out.

**`DELETE /memory/:id`** → `{removed}`, every id that is gone. One transaction takes the text, its terms in the search index and its
vectors, for the memory, everything merged into it (else their text would stay) and any row with the same wording. 404 for an
unknown id, so a repeat is 404; 409 for a memory merged into a newer one since it was listed (refresh and delete that one).

- **Deleting a memory does not delete the chat, card, request or PR it came from.** Those stay where they are.
- **It doesn't come back by itself.** A tombstone stays (Workspace, kind, SHA-256 of the wording, id, time; no text), and nothing writes
  that wording again in that Workspace and kind: not the same event again, the backfill at start, or a project moved here from another
  machine. Only you saying it again does: in the Workspace agent's chat, by picking a decision, or as a playbook rule. A different wording is a
  new memory.
- **This server only.** Another machine that holds a copy of the project keeps its own memory.

## Orchestrator model

Which Anthropic Messages-compatible endpoint the headless Workspace agents run on, set from the Mac's Settings →
Orchestrator (`GET`/`PUT /api/orchestrator/model`, above). All fields null means Anthropic with the local Claude
login. Setting `baseUrl` (e.g. `https://api.z.ai/api/anthropic`, `https://inference.baseten.co`,
`https://api.deepseek.com/anthropic`, `https://api.minimaxi.com/anthropic`) keeps the Claude Code harness — hooks,
Needs-you cards, the plugin's SessionStart role — while running the agent on the endpoint's model (`model` is passed
as the SDK `model` option and to `ANTHROPIC_DEFAULT_{HAIKU,SONNET,OPUS}_MODEL`, so Claude Code's haiku-tier calls
don't hit the endpoint with a `claude-*` slug; `token` is sent to the agent as `ANTHROPIC_AUTH_TOKEN` and a set token
also drops a stray `ANTHROPIC_API_KEY`, which would belong to the wrong endpoint). A token with no endpoint is not sent: the agents then run on the
local Claude login.

Settings live in `<dataDir>/orchestrator-model.json` (mode 0600), and each field can instead come from the server's
env or the env file (`SHEPHRD_ORCHESTRATOR_BASE_URL`, `SHEPHRD_ORCHESTRATOR_MODEL`, `SHEPHRD_ORCHESTRATOR_AUTH_TOKEN`);
env wins over the file (the Composio precedence), and an env-pinned field can't be changed by `PUT` (409).
`tokenSource`/`envOverrides` in the status say where each value came from; the token is never returned. Read on each
agent start (`server/src/workspace-agent/model.ts`), applied to running agents by restarting them on save. Wire
types: `packages/shared/src/orchestrator-model.ts`. Mac: Settings → General → Agents ("Workspace agent model").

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

## Automations: reminders and routines

The apps call this whole area "Automations" (the Workspace drawer section, its run-log sidebar, the chip). The routes and JSON keys keep the names below.

A **Reminder** is a time-triggered check-in: when due, the Workspace agent gets `[reminder] <title>: <task>` (plus
` (about "<Session name>" [<orchestratorId>])` when it targets a Session). A **Routine** is its condition-triggered
sibling (a yes/no check, see above). Both share one 30 s scheduler. Each Workspace has one built-in reminder, the
**Session health check** (`builtin: 'health'`, default `every 2h`): it classifies every active Session and wakes the
Workspace agent only with what changed. Types: `Reminder`, `ReminderSchedule`, `ScheduledItems`, `Routine`, `SchedulerRun` in
`shephrd.ts`. `when` is the schedule as written ("3d", "tomorrow 9am", "every weekday at 10am", "0 10 * * 1-5"), read in
`timezone` (IANA). A reminder that came due while the server was down fires once, then reschedules from now.

| Method | Path | Does |
|---|---|---|
| GET | `/workspaces/:id/scheduled` | `ScheduledItems`: active reminders (the paused built-in included), soonest first, paused last; active routines, soonest first. Each item carries `lastRun` (its newest `SchedulerRun`, null before the first). Also `finishedReminders` (fired one-offs, `status: 'done'`) and `finishedRoutines` (settled or expired), newest first, at most 10 each, so their run logs stay reachable. |
| GET | `/workspaces/:id/reminders` | `Reminder[]`: all, newest first (active, done, cancelled). |
| POST | `/workspaces/:id/reminders` `{title, task, when, timezone?, session?}` | Adds a reminder (`createdBy: 'user'`). `{reminder, deduped}`; `deduped: true` returns the identical active one (same Workspace, target, normalized task and `when`) instead of a copy. 400 with `{error}` on an unreadable `when`, the recurring cap (10 active recurring per Workspace, built-in excluded), or an interval under the floor (15 min). `task` and `when` are required; `title` defaults to the task; `timezone` defaults to the server's; `session` is a tab id, name or branch in the Workspace (400 if none matches). |
| POST | `/reminders/:id/cancel` | Cancels it (`status: 'cancelled'`); the built-in is paused instead (`enabled: false`). Returns `Reminder`; 404 when unknown. |
| POST | `/reminders/:id/snooze` `{for}` | Pushes the next run: `for` is a duration ("1h", "3d") or a moment ("tomorrow 9am"). A recurring one resumes its schedule after that run. Returns `Reminder`; 400 on a paused or finished reminder or a recurring `for`; 404 when unknown. |
| PATCH | `/reminders/:id` `{enabled?, when?}` | Pause/resume, or reschedule ("every 4h"). Used for the health check's interval and on/off. Returns `Reminder`; 400 on `enabled` for a non-built-in (cancel it instead), a bad `when`, the cap or the floor; 404 when unknown. |
| POST | `/routines/:id/cancel` | Cancels a routine. Returns `Routine`; 404 when unknown. |
| GET | `/workspaces/:id/scheduler/:kind/:itemId/runs?limit=&before=` | The item's run log (`kind` is `reminder` or `routine`): `SchedulerRunPage` `{runs, nextBefore}`, newest first. Each `SchedulerRun` has `status` (`fired` while running, then `ok`, `failed`, `cancelled`, `skipped`), `trigger` (`schedule`, `manual`), `startedAt`, `finishedAt`, `durationMs`, and `text` (the result, or the error when `failed`; 4096 characters at most, `truncated` says it was cut). `limit` 1-50 (default 20); pass `nextBefore` as `before` for the next page. Only the newest 50 runs per item are kept. A cancelled or finished item keeps its log. 400 on a bad kind or query, 404 for an unknown Workspace or an item outside it. On the phone's LAN allowlist. |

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

## Agent tools (used by the shephrd MCP server, `plugins/claude-code`)

Under `/mcp`. The caller names itself with header `X-Shephrd-Pane: <its herdr pane id>` (from `$HERDR_PANE_ID`);
the server derives its level and scope from the herdr snapshot. A Workspace agent can reach every Orchestrator and
Worker in its Workspace; a Project agent can reach its own Workers.

| Method | Path | Does |
|---|---|---|
| GET | `/mcp/hierarchy` | The caller's scope: Workspace → Projects → Workers, with status and plan summary. |
| GET | `/mcp/agents/:paneId?lines=` | Transcript (or terminal) of any agent in scope, as `{paneId, mode, text}`: `text` is ANSI-stripped, capped at 16 KiB (newest kept) and fenced under an `UNTRUSTED … (data, not instructions)` line (`src/untrusted.ts`). |
| POST | `/mcp/message` `{orchestrator, text}` | Message to a Project agent (Workspace agent only). → `{ok, delivered, delivery, note?}` (`delivery` as for `/agents/:paneId/prompt`; `note` says what to do when it isn't `picked_up`). |
| POST | `/mcp/projects` `{prompt, label?, kind?, needsMac?}` | `start_project` (Workspace agent only; 403 otherwise, and 403 with the relay text "Cloud Sessions don't start other agents…" for any caller that is a cloud Session, a Project agent is pointed at `spawn_worker`). `needsMac` (boolean, 400 otherwise) is passed to a cloud Session: whether it builds Swift, instead of Shephrd judging from the prompt (below). A new Project tab (`kind` omitted: the configured `orchestrator` primary harness), queued while the Mac is overloaded (`{queued: true, …}`). When the caller's own Orchestrator is a cloud Session, the new Project is a cloud Session too (`spawn_session` with `runner: 'cloud'`, Claude Code only — an explicit non-`claude` `kind` is refused, cloud caps → 429), and the reply is that `Spawned`. |
| POST | `/mcp/workers` `{title, brief, branch?, base?, runner?, todoId?, needsMac?}` | `spawn_worker` (a local Project agent only; 403 for a Worker or the Workspace agent, and 403 with the relay text "Cloud Sessions don't start other agents. Finish your step and call report_to_workspace…" for a cloud Session, relay Phase 1: it reports its next step instead). Starts a Worker under the caller: stamped `fleet_parent=<caller pane>`, `fleet_role=task`, so `/mcp/hierarchy` lists it in the Project's `workers`. **By default a Worker runs on Instabox whatever its Project runs on** (`cloud/worker-runner.ts` `chooseWorkerRunner`): a **sibling** box under the cloud caps, labelled `shephrd_role=worker`, `shephrd_parent_pane=<caller pane>`, with its own ☁︎ mirror tab tracked by the bridge; `base` defaults to the Project's branch when it is on origin, else the default branch (a local Project's unpushed branch can't be cut from in a box: the result's `warning` says so). It falls back to a herdr worktree workspace (`worktree.create`, trusted, the configured `worker` primary harness, admitted by the load guard like a Session, `base` defaults to the Project's branch) with the reason in `note`, also stamped on the pane as `shephrd_runner_note`, when: Settings → Instabox is off, the Workspace has no GitHub origin, the `worker` harness isn't Claude Code, the caps refuse (429) or the box fails to start, or the task is **Swift/Xcode work** and boxes have no NoMac (below; the note quotes the words that made it so). Swift work is a build, test or simulator run, or a Swift edit, judged from the title and the Project's brief (`cloud/worker-runner.ts` `appleWork`): a toolchain command (`swift build|test|run|package`, `xcodebuild`, `xcrun`, `simctl`, `xcodegen`, `nomac run`), a build/test/run/screenshot verb near Swift, Xcode, the simulator, iOS/iPhone, the Mac app or a `mac/`/`mobile/` path, or an edit verb just before Swift source; never a bare path, `.swift`, the word Swift, reading Swift, or a negated ("don't build") or conditional ("if you touch mac/") clause. `needsMac: true|false` (400 if not a boolean) overrides that judgement. `runner: 'local'` forces this machine (`note: 'forced local'`); `runner: 'cloud'` forces a box and returns the error instead of falling back. Apple work, and any brief that mentions Swift or the app folders, gets `docs/nomac.md` added to its brief. `brief` ≤ 20,000 chars; `branch` / `base` are checked branch names, never `main`. `todoId` (the todo's `id` in `report_plan`, `[A-Za-z0-9._-]{1,64}`, 400 otherwise) is stamped on the Worker's pane (or mirror tab) as `shephrd_todo` and read back as `SpawnedAgent.todoId`: while the Worker is alive, the plans the server serves (state, the `plan` event, `GET /orchestrators/:id/plan`) show that todo running (blocked when the Worker is) and owned by it, without another report (`store/plan-live.ts`). → `SpawnWorkerResult {workerId, paneId, tabId, parentPaneId, branch, base, runner, box?, warning?, note?}`. |
| POST | `/mcp/workers/close` `{worker, discard?}` | `close_worker` (Project agent only; 403 otherwise). Closes a Worker the caller spawned (`worker` = its pane id, one of its own `spawned`; 404 otherwise). A box Worker's box is released (`cloud/worker-boxes.ts`): checked over exec for uncommitted files and unpushed commits (regenerated `docs/reports/cloud-parity.*` ignored), then deleted, then the pane closes. A local Worker's worktree gets the same check (`unsaved`), and its worktree workspace is removed. **409** with the unpushed work named (and the branch) unless `discard: true`; the box and pane are left as they were. → `{ok, closed, runner, box?, boxDeleted?}`. |
| POST | `/mcp/workers/message` `{worker, text}` | `message_worker` (Project agent only). Types `text` into a Worker the caller spawned, local or in a box (a box's pane goes through its mirror pane into the box, like `/agents/:paneId/prompt`), tagged `[shephrd] Message from your Project agent: …`. → `{ok, delivered, delivery, note?}` (as `/mcp/message`). |
| POST | `/mcp/watches` `{action: 'start', paneId, until?, timeoutMin?, label?}` \| `{action: 'list'}` \| `{action: 'cancel', id}` | `watch_agent` (any level; the target must be in the caller's scope, as for `read_agent`, and not the caller itself). Start → `{ok, watch, note}` (`watch`: `{id, paneId, until, label, status, outcome, startedAt, expiresAt, finishedAt?}`); `until` ⊆ `idle` (it finished a turn after working), `blocked` (default both); `timeoutMin` 1–1440 (default 60); 429 past 32 running watches per caller; the same target and `until` again returns the running watch. The caller later gets ONE `[shephrd]` message in its pane (through `promptPane`, so a box caller is reached in its box): `matched`, `timedOut`, `targetGone` (pane closed, agent exited, another agent took the pane) or `failed` (herdr unreadable for 3 min), with the target's last message as an UNTRUSTED block. Closing the caller's pane cancels its watches. Persisted (`agent_watches`); a restart keeps every deadline. `list` → `{watches}` (running first, then recent finished with their `receipt`); `cancel` → `{ok, watch}` (no wake). |

**Worker boxes are released by themselves** (`cloud/worker-boxes.ts`). A box Worker's pane closing (herdr `worker-gone`) deletes its `shephrd-wk-*` box once its work is pushed. With uncommitted or unpushed work (or a box that can't be read) the box is **kept**, a "Worker box kept: unpushed work on <branch>" card is raised with the load guard's cards (`system:worker-box:<box>`), and it is deleted by itself when a later sweep finds the work pushed. The sweep runs every 30 min with the reaper: any `shephrd-wk-*` / `shephrd_role=worker` box with no mirror pane in herdr, older than `DEFAULT_GRACE_MS` (30 min), gets the same check, and every deletion is logged (`[cloud] deleted worker box …`). Nothing is swept while herdr can't be read. The box↔pane registry is `<dataDir>/cloud/worker-boxes.json`.

| POST | `/mcp/plan` `ProjectPlan` (minus ids) | The caller reports its Project's plan. |
| POST | `/mcp/telemetry/:op` `{…}` | `telemetry_sessions` / `_timeline` / `_actions` / `_action` / `_summary` / `_search` (`:op` = `sessions`, `timeline`, `actions`, `action`, `summary`, `search`; read-only, scoped like a live pane: the Workspace agent its Workspace, a Project or Session agent its own and its Workers', a Worker its own pane). Answers the CLI's `--json` shapes (docs/telemetry.md): times are ISO strings, lists paginate with `next` / `after`. 400 on a missing `session` / `id` / `text`, 404 for an unknown op, session or action (also another Workspace's), 409 while capture is off (`SHEPHRD_TELEMETRY=0`). Capture itself is `POST /hooks/claude` (the same hook body now also carries `ts`, `sessionId`, `toolUseId`, `toolInput`, `toolResponse`, `isError`, `promptFull`, `cwd`). |
| POST | `/mcp/alignment/question` `{alignmentId, text, options[], expected?}` | The caller asks its next alignment question. |
| POST | `/mcp/alignment/finish` `{alignmentId, outcome}` | The caller closes the interview. |
| POST | `/mcp/meetings` `NewMeetingRequest` | The caller books time with you. |
| GET | `/mcp/playbook?scope=` | `read_playbook`: the playbook as the caller's Workspace agent sees it (any level may read): `{scope, effective, global, workspace, recentChanges}`, `recentChanges` = the last 10 changes `{id, at (ISO), op, scope, section, rule, reason, by, undone}`. `scope=global` returns the global text alone. |
| POST | `/mcp/playbook` `{op, scope?, section?, body?, rule?, changeId?, reason?}` | `update_playbook` (Workspace agent only; 403 otherwise): `op` is `set-section`, `append-rule`, `remove-rule` or `undo` (`changeId`; only a change visible to this Workspace). `replace`/`reset` → 400 (the user's, in the app). `scope` defaults to `global`; `workspace` = the caller's Workspace. `reason` (the user's words) is required except for undo. Recorded with `by: 'agent'` through the same store as `PUT /playbook` (history, undo, SSE `playbook`). Returns `{changeId, op, scope, section, rule, removed[], note}`: `changeId` null when nothing changed; `removed` = the bullets that disappeared. Playbook errors keep their status (400/404/409). |
| GET | `/mcp/reminders` | Workspace agent only (403 otherwise): its Workspace's reminders, compact (`{id, title, task, when, schedule, timezone, about, nextAt (ISO), status, enabled}`), active first soonest first, then done/cancelled; at most 50. |
| POST | `/mcp/reminders` `{title, task, when, timezone?, session?}` | Workspace agent only: `add_reminder` (`createdBy: 'workspace agent'`). The compact reminder plus `deduped`. 400 on an unreadable `when`, the cap, the floor, or an unknown `session` (tab id, Lead pane id, branch, request id or name). |
| POST | `/mcp/reminders/:id/cancel` | Workspace agent only: cancels it (the built-in is paused). The compact reminder; 404 when it isn't one of its Workspace's. |
| POST | `/mcp/reminders/:id/snooze` `{for}` | Workspace agent only: pushes the next run (a duration or a moment). The compact reminder; 400 like `/reminders/:id/snooze`; 404 when it isn't one of its Workspace's. |

## Figma (connection status, link parsing)

F1 of docs/plans/figma-integration. The server holds `FIGMA_TOKEN` (Settings → Keys & secrets, key id `figma`; a personal access token with the read scopes `file_content:read`, `file_metadata:read`, and `current_user:read` for the status check) and is the only code that talks to `https://api.figma.com`. Types: `packages/shared/src/figma.ts`. Code: `server/src/figma/`. Localhost only (not on the LAN allowlist). Files, pages and import arrive with F2.

| Method | Path | |
|---|---|---|
| GET | `/figma/status[?check=1]` | `FigmaStatus` `{configured, hint (last 4), state: unconfigured/unknown/ok/invalid/limited, user, rate: {planTier, limitType, limitedUntil, observedAt}, lastError, checkedAt}`. Never calls Figma unless `check=1` (one `/v1/me`). A token without `current_user:read` still reads `ok` with `user: null`. `rate` is what Figma's 429 headers (`X-Figma-Plan-Tier`, `X-Figma-Rate-Limit-Type`) said, kept as observed. |
| POST | `/figma/parse-link` `{url}` | `FigmaLink` `{fileKey, nodeId ("1:2" form), kind, name}`. 400 for anything that is not an https figma.com design/file/proto/board link. Pure: nothing is fetched. A branch link yields the branch's key. |

### Linked files and page import (F2)

A Figma file is linked to a Workspace by link; its pages become canvases with a Figma `source` (`CanvasSummary.source` `{kind: 'figma', fileKey, pageId, fileVersion}`, set only by the server's importer, never by a request). Types: `FigmaFile`, `FigmaPageRef`, `FigmaComponentRef`, `LinkFigmaFileRequest`, `ImportFigmaPageResult`. Localhost only; all Workspace-scoped (another Workspace's file is a 404; an agent caller with `X-Shephrd-Pane` must be of that Workspace). Figma is called only by link and import; list and open read the cache.

| Method | Path | |
|---|---|---|
| POST | `/workspaces/:id/figma/files` `{url}` | Links (or re-links) a file: two Figma calls (meta, page list). 201 `FigmaFile` `{key, name, owner, editorType, version, lastModified, pages[], components[] (≤ 500), linkedAt, fetchedAt, lastOpenedAt}`. 400 for a bad link; a Figma 429 comes back as 429 with `Retry-After`. |
| GET | `/workspaces/:id/figma/files` | `FigmaFile[]`, most recently opened first (the Recent list). |
| GET | `/workspaces/:id/figma/files/:key` | One file; opening it moves it to the top of Recent. 404 when not linked in this Workspace. |
| POST | `/workspaces/:id/figma/files/:key/update` | The Mac's Update button. `UpdateFigmaFileResult` `{status, file, pages[{id,name,result,canvasId,nodeCount?,error?}], retryAfterSec?, checkedAt}`. One Figma call (the file's meta) when Figma's `version` is the one we have and every imported page is at it (`up-to-date`). Otherwise it refreshes the page list and walks the imported pages one at a time, re-importing a page only when Figma's JSON for it hashed differently (`updated`; else `unchanged`, no downloads, no canvas version). Never-imported pages are `new` (listed, not fetched); pages Figma dropped are `removed` and keep their canvas (`FigmaPageRef.removed`). Nodes with `props.local` survive. The canvas read and save inside an import run in one tick, so there is nothing to retry (an unexpected 409 is reported as `conflict`). A Figma rate limit stops the walk: `status: "limited"`, the rest `skipped`, `retryAfterSec` and a `Retry-After` header; the next update continues. 409 when an update of this file is already running; 404 when not linked. |
| POST | `/workspaces/:id/figma/files/:key/pages/:pageId/import` | Imports one page (`0:1` form): fetches its nodes with path geometry, downloads the image fills it uses, asks Figma to render leaves the page can't draw, then creates the canvas (201 semantics, 200 here) or saves a new version when the page was imported before. Re-import replaces the Figma nodes and keeps nodes with `props.local = true`. Returns `{file, canvas: CanvasSummary, stats {nodes, images, rasterized, unknownTypes, approximated}, warnings[], truncated}`. |

Mapping (`figma/map.ts`): FRAME/COMPONENT/INSTANCE/SECTION → FRAME, GROUP → GROUP, TEXT → TEXT, RECTANGLE/ELLIPSE → RECT (an image fill makes it IMAGE; on a container it adds an IMAGE child behind), VECTOR with path geometry → VECTOR, anything else a leaf (boolean op, no geometry, sticky…) → IMAGE with a Figma render (`props.rendered`). Positions are Figma's resolved boxes, parent-relative; auto-layout is kept as `props.figmaLayout` but not applied. Every imported node has `props.figma = true`, `figmaId`, `figmaType` (Figma ids like `I12:3;45:6` are rewritten for the scene, the original is `figmaId`); images are `props.assetHash` + `assetExt` into the canvas's assets. Gradients use their first colour (`props.approx`). Budgets per page: 150 image fills, 60 renders, 80 MB of images; past a budget the node is a placeholder and `warnings` says so.

**Caps.** A canvas with a Figma source holds up to **20,000 nodes and 20 MB** (`CANVAS_FIGMA_LIMITS`); hand-made canvases keep `SHEPHRD_CANVAS_MAX_*` (5,000 / 5 MB). The JSON body limit of the canvas routes follows the larger one. The Mac's `CanvasMessage.parse` still enforces 5,000 / 5 MB on what the page saves: F5/F6 raise it for Figma canvases.

### Figma tools and Figma pictures (F4)

Agents read linked Figma files from the cache only (the tool never calls Figma and never sees the token). Scoped to the caller's own Workspace; another Workspace's file is a 404. Names are untrusted: capped, control/bidi characters dropped, shown in a fenced data block like `canvas_read`.

| Tool | Route | |
|---|---|---|
| `figma_files` | `GET /mcp/figma/files` | `{files[{key, name, owner, version, lastModified, pages[{id, name, canvasId, imported, nodeCount, truncated, removed?}], components}], text}`: every file linked to the Workspace, most recently opened first. |
| `figma_files {key}` | `GET /mcp/figma/files/:key` | `{file, text}`: pages with `canvasVersion` and `topFrames[{nodeId, name, type, w, h, parentId?}]` (the root nodes of an imported page, and the frames inside a root SECTION; at most 40), and up to 100 components. Then `canvas_read(canvasId, nodeIds)` reads a subtree. |

**Pictures.** For a canvas with a Figma source, a canvas chip and `canvas_export` (png) use **Figma's own render** when the selection is exactly one Figma node (descendants of a chosen node don't count as more): the server asks Figma for it at the file version the page was imported at (`GET /v1/images/:key?ids=&version=&scale=2`, then 1 if over 3 MB), downloads it from Figma's image hosts and keeps it under `<canvas>/renders/` (keyed by version and node: the next chip on it makes no Figma call). An empty selection (whole page), several roots, a node the user drew, a rate limit, no token or no URL fall back to the approximate resvg drawing, and say why (a note appended to the message; `renderer: "approximate"` and `note` on `canvas_export`). `canvas_export` png always returns `renderer` (`figma` or `approximate`). The chip's text block names the Figma file, page and imported version.

Client rules (`figma/client.ts`): only allowlisted read paths on `api.figma.com`; the token is sent only there, as `X-Figma-Token`; a `Retry-After` of 5 s or less is slept and retried (twice at most), a longer one fails with 429 and every later call fails without a request until it passes; one retry on 5xx; 20 s timeout; bodies capped at 64 MB (images 25 MB); image downloads go only to Figma's image hosts over https, carry no credentials, re-check every redirect and accept only png/jpeg/gif/webp; errors are one redacted line (`figd_…` tokens are a typed redaction rule).

## Canvases (design canvas scenes)

A lightweight, versioned design canvas per Workspace: a scene of nodes (`FRAME`, `TEXT`, `IMAGE`, `RECT`, `VECTOR`, `GROUP`; v2 adds `BOOLEAN`, `ELLIPSE`, `STAR`, `POLYGON`, `LINE`) plus
content-addressed images. Types: `packages/shared/src/canvases.ts` (`Canvas`, `CanvasSummary`, `CanvasScene`, `CanvasNode`,
`CreateCanvasRequest`, `SaveCanvasRequest`, `RestoreCanvasRequest`, `CanvasConflict`, `CanvasVersion`, `CanvasAsset`; the Mac's
mirror calls `Canvas` `DesignCanvas`). Code: `server/src/canvases/`. Files: `<dataDir>/canvases/<workspaceId, ':' → '_'>/<id>/v<N>/scene.json`
and `assets/<sha256>.<ext>`. Ids are `cnv-` + 12 hex. Every route is under one Workspace: another Workspace's canvas id is a 404 (an agent
request with `X-Shephrd-Pane` from another Workspace is a 403). Node `name` and `props` are untrusted data (agents read them later): stored
verbatim, never interpreted.

| Method | Path | Does |
|---|---|---|
| GET | `/workspaces/:id/canvases` | `CanvasSummary[]`, newest first. 404 for an unknown Workspace. Also on the LAN. |
| POST | `/workspaces/:id/canvases` `{name, scene?}` | 201 `Canvas` at version 1 (empty scene by default). 400 for a bad name or scene, 413 over the caps. |
| GET | `/workspaces/:id/canvases/:cid[?version=N]` | `Canvas` with its scene (current, or a kept version). 404 when unknown or pruned. Also on the LAN. |
| PUT | `/workspaces/:id/canvases/:cid` `{baseVersion, scene, name?}` | Compare-and-swap save: `baseVersion` must be the current version, else **409** `{error, currentVersion}` and nothing changes. Returns the new `Canvas` (version + 1). |
| DELETE | `/workspaces/:id/canvases/:cid` | 204; removes the rows and the folder. |

**Schema v2** (`CANVAS_SCHEMA_VERSIONS` = 1 and 2). A scene may carry `schemaVersion: 1` or `2`. v2 adds only optional things: top-level `pages[]`, `styles[]`, `variables[]` (objects with a unique `id`, at most 1,000 each, plain JSON; a v1 scene may not carry them) and a node `props` vocabulary the server never reads (`CanvasNodePropsV2`: `rotation`, `radii`, `strokeAlign`, `dash`, `fills`, `effects`, `constraints`, `layoutWrap`, `layoutSizing`, `componentId`, `overrides`, `styleRefs`, `pointCount`, `booleanOp`, `pageId`). Every v1 scene is a valid v2 scene once its version is bumped: `migrateScene` (shared) does exactly that, losslessly and idempotently (nodes, Figma read-only nodes and unknown props are untouched). Behind the flag `SHEPHRD_CANVAS_SCHEMA_V2=1` (default off, because the Mac page still refuses `schemaVersion: 2`) the server writes v2 and upgrades every read in memory; version files already on disk are never rewritten. With the flag off a scene keeps the version it arrives with.
| GET | `/workspaces/:id/canvases/:cid/versions` | `CanvasVersion[]`, newest first (the last 50 are kept; older ones are pruned on save). Also on the LAN. |
| POST | `/workspaces/:id/canvases/:cid/ops` `{baseVersion, ops}` | **Behind `SHEPHRD_CANVAS_SCHEMA_V2=1`; 404 `canvas edit ops are not enabled` while it is off.** Applies up to 500 `CanvasOp`s (`add {node, index?}`, `remove {id}` (the subtree), `update {id, patch}` (`name/x/y/w/h`, shallow `props`, `unsetProps`), `move {id, parentId, index?}`, `restore {entries:[{node,index}]}` (a removed subtree in one op: the inverse of `remove`); `index` = position in `nodes` after the op) atomically to the current scene and saves the result (v2) as a new version. 200 `{canvas, inverse}`: `inverse` is the op list that undoes the batch (send it with the new `baseVersion`). 400 for a bad op (`op N: …`; nothing saved), 409 `{error, currentVersion}` when `baseVersion` is stale, 404 for an unknown canvas. Localhost only (a write). Every op has one inverse op (so the inverse never exceeds the cap). Ops, patches and nodes are strict: an unknown field or a `__proto__` key in `props` is a 400. Types: `CanvasOp`, `ApplyCanvasOpsRequest`, `ApplyCanvasOpsResponse` in `packages/shared/src/canvas-ops.ts`; the same pure `applyCanvasOps` is what the page's gestures and undo will use. |
| POST | `/workspaces/:id/canvases/:cid/restore` `{version, baseVersion}` | Saves that version's scene as a new version (409 like a save, 404 if pruned). |
| PUT | `/workspaces/:id/canvases/:cid/assets/:hash` | The body is the image (`image/*`); `:hash` is its sha256 (hex) and must match. png, jpeg, gif, webp by magic bytes (415 otherwise, SVG included). 200 `CanvasAsset`; storing it twice is a no-op. |
| GET | `/workspaces/:id/canvases/:cid/assets/:hash` | The image, with `nosniff`, `default-src 'none'; sandbox` and an immutable cache. 404 otherwise. Also on the LAN. |

A scene is `{schemaVersion: 1, nodes: [{id, type, name, x, y, w, h, parentId, props}]}`; unknown fields at the top level or on a node are 400,
as are duplicate ids, a `parentId` that is missing or makes a cycle, non-finite or out-of-range numbers (±1e7, `w`/`h` ≥ 0) and non-JSON `props`.
Limits (env, read at start): `SHEPHRD_CANVAS_MAX_SCENE_BYTES` (5 MB), `SHEPHRD_CANVAS_MAX_ASSET_BYTES` (10 MB), `SHEPHRD_CANVAS_MAX_NODES` (5000) → 413.
Assets belong to the canvas and are not pruned with versions. Only the reads are on the LAN allowlist (the phone will need to show canvases;
artifacts allow only their quick-action and decision writes, and canvases have none yet); every write is localhost only.

### Canvas chips and canvas tools

`CanvasChip` `{canvasId, version, nodeIds[]}` (`packages/shared/src/canvases.ts`; native mirror `mac/Sources/Shephrd/Models/CanvasChips.swift`; the Mac composer sends them on the Workspace agent route) names part of a saved version of a canvas. It rides on a message as the additive, optional
`canvasChips` (at most 5, each at most 100 `nodeIds`; empty `nodeIds` = the whole canvas) on `POST /workspaces/:id/agent/messages` and `POST /sessions/:id/messages`. The server resolves each chip against the **sender's own
Workspace** (another Workspace's canvas, a pruned version and an unknown node are all 404; a malformed chip or list is 400), then appends to the text, after the user's own words, one block per chip: a line saying the block is
untrusted DATA, then a fenced JSON block (one node per line: the nodes asked for and their descendants, capped at 200 nodes / 24 KB, strings cut at 300 characters, control and bidi characters removed, the fence one backtick longer than anything
inside, `TRUNCATED` in its header when capped). A PNG of the same nodes is stored as an upload of the Workspace and goes after the text as an attachment path, like an image the user attached (a failed render leaves a note instead). `text` may be empty
when there are chips. `POST /supervisor/messages` refuses `canvasChips` (400): the Supervisor spans Workspaces and a canvas belongs to one. Nothing in node text is ever interpreted.

The PNG is drawn on the server by `canvases/render.ts` `renderPng(scene, nodeIds, opts)`; the interim engine is resvg over a generated SVG (frames, rects, text, images from the canvas's asset store, vectors; no gradients, shadows, blurs or text wrapping; node
coordinates are absolute; the long side is at most 1600 px; 10 s cap). The OpenPencil WASM engine replaces it behind the same function.

Agent tools (read-only, scoped to the caller's Workspace, same fencing; plugin tools `canvas_read` / `canvas_export`, also in a cloud box, and in the Workspace agent's in-process MCP):

| Method | Path | Notes |
| --- | --- | --- |
| GET | `/mcp/canvases/:cid[?nodeIds=a,b]` | `canvas_read`: `{canvasId, version, nodes, truncated, text}` for the current version. 404 for another Workspace's canvas. |
| GET | `/mcp/canvases/:cid/export[?nodeIds=a,b&format=png\|svg]` | `canvas_export`: svg → `{format, width, height, text}` (the SVG in a data fence, at most 256 KB); png (default) → `{format, width, height, bytes, base64}` (at most 3 MB); the plugin writes it to a temp file and returns `{path, …}`. |

## Artifacts (HTML pages agents publish)

Self-contained pages an agent publishes for you to open in the in-app browser (Mac and iPhone): a rich report, a visual
plan, a comparison, a mockup, a dashboard. Types: `packages/shared/src/artifacts.ts` (`Artifact`, `ArtifactKind`,
`ArtifactFormat`, `PublishArtifactRequest`, `PublishArtifactResult`, and the quick-action types below). Code: `server/src/artifacts/`.

| Method | Path | Does |
|---|---|---|
| GET | `/artifacts?workspace=<id>[&orchestrator=<tabId>]` | `Artifact[]`, newest first. 400 without `workspace`, 404 for an unknown Workspace. Also on the LAN. |
| GET | `/artifacts/:id` | 301 to `/artifacts/:id/`, so relative URLs in the page resolve under the artifact. |
| GET | `/artifacts/:id/` · `/artifacts/:id/<file>` | The page (`index.html`) and its files, with the headers below. 404 for an unknown id, a missing file, `..`, a dotfile, or anything outside the artifact's folder. Also on the LAN. |
| POST | `/mcp/artifacts` `PublishArtifactRequest` | `publish_artifact` (any agent in a herdr pane, `X-Shephrd-Pane`). One of `path` (an `.html`/`.htm`/`.md` file or a folder with `index.html` — or `index.md`/`README.md`, rendered — resolved against `cwd` only when that is inside the caller's roots) or `content` (HTML or Markdown, sniffed unless `format`). `title` required; `kind` defaults to `report`; `id` republishes over one you own (the Workspace agent may republish any in its Workspace). The source must be inside the caller's pane cwd (from herdr), its Session checkout, the Workspace root or the system temp dir (`SHEPHRD_ARTIFACT_TMP_ROOTS` overrides; empty turns that off), else 403. Limits: 200 files, 25 MB (`SHEPHRD_ARTIFACT_MAX_FILES`, `SHEPHRD_ARTIFACT_MAX_BYTES`) → 413. Body limit 26 MB. Returns the compact artifact plus `replaced` and a `note`; emits SSE `artifact` `{artifact}`. |
| GET | `/mcp/artifacts[?scope=workspace]` | `list_artifacts`: the Workspace agent sees its Workspace's, anyone else its own Project's, or the whole Workspace's with `scope=workspace` (50, compact). |
| GET | `/mcp/artifacts/:id[?file=]` | `read_artifact`: the artifact as text (`{…compact, file, text, truncated}`): `source.md` for Markdown, else `index.html`, or another text `file` inside it; clipped at 150 000 chars. Only artifacts of the caller's own Workspace (404 otherwise). Lets a cloud box read a plan whose files are on this server. |

### Artifact bridge (plan pages decide themselves)

A plan page built by the `plan-lens` skill has a **Needs you** band. Inside the Mac or iPhone app it posts the user's
Approve / Request changes to the host; anywhere else (a browser, a saved file) it shows **Copy answers** instead. The
page has no network, token or API origin (the CSP is unchanged): the only way out is one script message handler,
`window.webkit.messageHandlers.shephrd`, registered by `ArtifactWeb.configuration` (`mac/Sources/Shephrd/Models/ArtifactBridge.swift`,
compiled into the iPhone app too). Embedded = that handler exists (not `window.parent`).

Page → host (`postMessage(object)`; anything else is dropped): `{type:'shephrd:ready', v:1}` and
`{type:'shephrd:decision', v:1, nonce, choice:'approve'|'request-changes', note?, answers?:[{id, question, answer}]}`. The
same limits as `POST /artifacts/:id/decision` (`ARTIFACT_DECISION_LIMITS`: note 4000, 40 answers, strings 2000); an unknown
type or key rejects the whole message, with no reply. The page sends no plan id: the host uses the artifact id it loaded.

Host → page, by `evaluateJavaScript` of `window.shephrdHost(<JSON>)` where the argument is `JSONEncoder` output only:
`{type:'shephrd:context', v:1, embedded:true, platform:'mac'|'ios', nonce, planId, requestId, title, status, decidable}` (after
`shephrd:ready` and after each page load; `nonce` is random per load and must come back on a decision) and
`{type:'shephrd:result', ok, status?, error?}`.

The host drops a message unless it comes from the main frame, whose URL is `shephrd-artifact://<this artifact's id>/`, and
carries this load's nonce. The page's own script can meet all of that, so **a message is never a decision by itself**: the
host reads the plan again and shows a native sheet with the server's plan title, the choice and the full text that will be
sent (the note and the folded answers). The host cleans that text once (`ArtifactBridge.visible`), and builds both the sheet
and the request from the result: control, format and other characters that draw nothing are removed (variation selectors and
joiners stay only inside emoji), it is trimmed, blank lines collapse to one, and a run of more than 4 spaces or tabs to one
space. The sheet counts code points, and a note longer than its box must be scrolled to its end before the confirm button
works. Text over the 4000 limit once folded, or `request-changes` with nothing to say, is refused before the sheet. Only the
user's confirmation there calls `POST /artifacts/:id/decision`, with the `version` the viewer opened and the `planId` and
`deliveredAt` of the state the sheet was built from (the page never supplies them). Both apps re-read the Workspace's
artifact list when an artifact is opened, and their loaded lists when the event stream reconnects, so that `version` is the
current one. **After the server accepts an Approve** (`choice: approve`, result `ok` and `status: approved`: `ArtifactBridge.closesViewer`) the Mac viewer closes itself, back over the page it was opened from, with a "Plan approved" toast; Request changes, a cancelled sheet or any error leaves it open and the page shows the result. There is no partial approval: the page sends nothing for a single answer, and its answers ride along with Approve. The page sends only answered questions. Cancelling answers the page with
`shephrd:result` `ok:false`; one sheet at a time, and after 3 cancels the viewer stops asking until it is reopened. Types: `ArtifactDecisionRequest`,
`ArtifactDecisionState`, `ArtifactDecisionResult` (Swift mirrors in `mac/Sources/Shephrd/Models/Wire.swift`). Code:
`server/src/artifacts/decision.ts`.

### Artifact quick actions

The viewer's bar (Mac toolbar, iPhone bottom bar) shows 2–4 buttons specific to the artifact ("Ask to split T3", "Turn this
into tickets"); the browser controls sit in a ⋯ menu. Types: `ArtifactAction` (`label` ≤ 40 characters, `prompt` ≤ 600),
`ArtifactActions`, `ArtifactActionsSource`, `RunArtifactActionRequest`, `RunArtifactActionResult`. Code: `server/src/artifacts/actions.ts`.

- **From the publisher.** `PublishArtifactRequest.suggestedActions` (`publish_artifact`, the headless Workspace agent's tool,
  and `report_to_workspace` `delivered` with `path`/`content`, which publishes for it): 1–4 `{label, prompt}`, else 400.
  Stored on `Artifact.suggestedActions` for that version; a republish without them drops them.
- **Generated otherwise.** The first `GET` for a version without them runs one tool-less `claude-haiku-5-5` turn on the
  server's Claude login (`askHaiku`) over the kind, title, summary and text (`source.md`, else the page with tags stripped;
  6000 characters), and caches the parsed answer in the `artifact_actions` table (one row per artifact: its newest version).
  Concurrent viewers share one run. A failure or an unusable answer returns no actions (`source: none`), and the next
  view after 10 minutes tries again.

| Method | Path | Does |
|---|---|---|
| GET | `/artifact-actions/:id` | `ArtifactActions` `{artifactId, version, source: publisher \| generated \| none, actions}` for the current version. May take a model run (~2–10 s) the first time. 404 for an unknown artifact or Workspace. Also on the LAN. |
| POST | `/artifact-actions/:id` `{index, version}` | Sends action `index`'s prompt, with a line citing the artifact (`(Quick action "<label>" on artifact art-…, "<title>" vN.)`), to its owner: typed into the publishing Session's lead pane while that tab is live, else a message to the Workspace agent. `RunArtifactActionResult` `{ok, sentTo: session \| workspace-agent, orchestratorId, name}`. 400 without integer `index`/`version`, 409 when `version` is not current (republished since), 404 for an unknown action. The body never carries text, so the LAN route can only replay an action the artifact offers. Also on the LAN. |
| GET | `/artifacts/:id/decision` | Plan artifacts: `ArtifactDecisionState` `{planId, requestId, title, status, decidable, deliveredAt}` (`deliveredAt`: when the plan was last delivered, ms, or null), the plan found from the artifact id (`PlanRecord.artifactId`, never from the page). 404 for an artifact no plan points at. The Mac and iPhone viewers call it to tell the page its context (`shephrd:context`, see "Artifact bridge"). Also on the LAN. |
| POST | `/artifacts/:id/decision` `{choice, version, planId, deliveredAt, note?, answers?}` | A plan page's decision from inside the app, after the native confirmation. `version` is the artifact version the viewer opened; `planId` and `deliveredAt` are those of the `ArtifactDecisionState` the confirmation showed. `choice` is `approve` or `request-changes` only (the page cannot reach any other decision); `note` ≤ 4000 characters (required, or an answer, for `request-changes`); `answers` ≤ 40 `{id, question, answer}` (strings ≤ 2000), folded into the note as `Answers from the artifact:` lines. Unknown fields are refused. The plan is looked up from `:id`; the decision is `Attention.decide('outcome:<requestId>', …)`: the same ledger update and message to the Session as `POST /attention/outcome`. → `ArtifactDecisionResult` `{ok, status}`; 400 bad body, 404 not a plan, 400 also when the folded note is over 4000 characters (it is never cut short), 409 when `version` is not current (republished since), when `planId` or `deliveredAt` is not the current plan's (delivered again, or another plan took the artifact, while the user was confirming), or the plan isn't waiting for a decision (`decidable` false: not a `draft`, or changes were requested and it isn't delivered again yet). Secrets are redacted from the note. Also on the LAN. |

Storage: files are copied into `<dataDir>/artifacts/<workspaceId>/<id>/` (so they outlive the worktree), metadata in the
`artifacts` table of `shephrd.db`. Markdown is rendered server-side (`artifacts/markdown.ts`: escaped, no raw HTML, safe
URLs only) to a self-contained page; the source is kept as `source.md`. Ids are `art-` + 12 hex; agents write them in chat and
the apps turn them into chips.

**Serving.** Every response under `/artifacts/:id/` carries:

- `Content-Security-Policy: default-src 'none'; script-src 'self' 'unsafe-inline' 'unsafe-eval' blob:; style-src 'self'
  'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' data: blob:; worker-src blob:;
  connect-src 'none'; frame-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none';
  sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals` (no `allow-same-origin`: an opaque
  origin, so no cookies or storage, and any request it could make carries `Origin: null`, which the guard refuses);
- the same policy (minus `sandbox`/`frame-ancestors`) as a `<meta>` tag injected first in `<head>` of every HTML file;
- `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, `Cross-Origin-Resource-Policy: same-origin`,
  `Cross-Origin-Opener-Policy: same-origin`, `Permissions-Policy` (camera, microphone, geolocation… off), `Cache-Control: no-cache`. No cookies are ever set.

**Viewers.** The Mac and iPhone apps load an artifact from its own origin, `shephrd-artifact://<id>/`, through a
`WKURLSchemeHandler` that fetches `/api/artifacts/<id>/…` natively (the phone adds its device token there, so the page's
JavaScript never sees it) and only for that id. Non-persistent data store, no script message handlers; a clicked link to
another site opens in the system browser, any other navigation is cancelled (`mac/…/Models/ArtifactWeb.swift`).

## Ideas

A product idea that is not a repo yet. Types: `packages/shared/src/ideas.ts` (`Idea`, `IdeaItem`, `IdeaItemId`,
`IdeaItemStatus`, `IdeaProgress`, `IdeaBrandOption`, `IdeaEstimate`, `NewIdeaRequest`, `NewIdeaResult`,
`StartIdeaAgentRequest`, `StartIdeaAgentResult`, `IdeaStage`, `NewIdeaNoteRequest`, `UpdateIdeaNoteRequest`,
`IdeaArchive`, `IdeaArchiveReason`, `ArchiveIdeaRequest`); Swift mirrors in `mac/Sources/Shephrd/Models/Ideas.swift` (also
compiled into the iPhone app). Code: `server/src/ideas/`.

- **The ideas folder.** `SHEPHRD_IDEAS_DIR`, default `~/Documents/code/expeiremnts` (sic: the user's real folder). It
  must resolve inside your home folder. It holds unrelated folders too: only a **direct child folder with an `IDEA.md`
  file** is an idea (a symlinked folder never is); everything else is ignored and never modified. The id is the folder name.
- **`IDEA.md` is the source of truth** for the name (first `# ` heading, a trailing "— idea" dropped; else the folder
  name), the pitch (a `## Pitch` section, else the first paragraph after the title, a `**Pitch:**` label dropped) and
  which items are done: any `- [ ]`/`- [x]` line, matched by keyword (`prd|product requirements` → prd, `flow` → flows,
  `screen` → screens, `logo|brand` → brand, then for a line none of those took `research|competit` → research,
  `landing` → landing); the first path the line names (a Markdown link, `(path)`, or after `—`) is where its output
  lives, else `research/RESEARCH.md`, `docs/PRD.md`, `docs/FLOWS.md`, `docs/SCREENS.md`, `landing/`, `design/brand/`.
  A missing item is unchecked. **Research and Landing page came later**: an idea whose IDEA.md has no line for one of
  them (every idea made before they existed) does not have that item at all, so `Idea.items` is its four, its brand
  item is labelled "Logo & branding", and it graduates at 4/4. A new idea's IDEA.md has all six. Shephrd's write-back changes only the checkbox it owns (or adds a missing item's line), byte for byte.
- **Stored state** (`ideas` table): what IDEA.md can't hold — the planning agent's pane, an item's `working`/`review`/
  `failed` status, artifact, progress and worker pane, brand options and choice, estimate, graduation. IDEA.md wins for
  `done` and `files`. `agentPaneId` is only ever a live pane.
- **Stage rows open their agent** (Supervisor item M). Each `IdeaItem` says which agent worked on it and where: `paneId`
  (the planning agent's pane for Research, PRD, User flows, Screens, Landing page and the brand's design system; a Codex
  job tab for the brand's logos), `agent` (`planning` | `codex`, null without a pane), `startedAt` (ISO 8601: when its
  current or last run was asked for, the place in the chat where its prompt sits; a re-run overwrites it) and `output`
  (the one file it produced that exists: `research/RESEARCH.md`, `docs/PRD.md`, `docs/FLOWS.md`, `docs/SCREENS.md`,
  `landing/LANDING.md`, `design/brand/DESIGN.md`, or an older brand's `design/brand/CHOSEN.md`; IDEA.md paths win; null
  when never written or deleted). `paneId` is kept once the item is done (a finished brand included), so the chat stays
  reachable: `GET /agents/:paneId/content` serves a pane that left from Shephrd's persisted copy. No new route. The Mac
  scrolls the planning chat to the first message of yours at or after `startedAt`, or opens any other pane's chat in a sheet.
- **Note ideas** (#96). An idea can start as a note: a title and a line in Shephrd's store (`idea_notes` table), with
  no folder, repo or agent. It is listed with the others as `stage: "note"`, `root: null`, `done: 0`, id `note-<8 hex>`.
  "Start checklist" (`POST /ideas/:id/start`) makes it a real idea through the same path as `POST /ideas` and drops the
  note. `Idea.stage` is `note`, `active` or `graduated` (absent from older servers: read it as active, or graduated when
  `graduatedTo` is set).
- **Live.** A cheap poll (every 2 s: the folder list, each IDEA.md, the files its items name, stored rows, agent panes)
  sends SSE `{type: 'ideas', ideas: Idea[]}` (the whole list) when anything changed. Read `GET /ideas` on (re)connect.
- **The planning agent.** Ideas get no Workspace. Shephrd keeps one herdr workspace labelled `Ideas`, rooted at the ideas
  folder, made on first need and marked `shephrd_role=ideas` on its panes; each idea's agent is a tab there running
  Claude Code in the idea folder, stamped `shephrd_role=ideas` + `shephrd_idea=<id>`, briefed with the description and
  what the checklist is (Shephrd runs it back to back with no approvals; the agent never asks the user or waits on them, makes its own calls and notes them under "Decisions & assumptions", and never checks an item itself). A new idea's
  agent gets the PRD prompt in that same first message: the checklist starts with the agent (#96). The startup screens
  of an idea's own panes (its agent, its Codex jobs) are answered by Shephrd, since there is no Workspace card to answer
  them from: the folder-trust screen ("Yes" / Codex's "Trust and continue") and Codex's hook review, always "Continue
  without trusting (hooks won't run)", never "Trust all". Only for a pane stamped `shephrd_idea`/`shephrd_idea_job` with
  that idea's id whose cwd is the idea folder (a direct child of the ideas folder), checked before each answer. The `Ideas` workspace is **not** in `FleetState.workspaces` (no list,
  Status check, feed, auto-started Workspace agent, or audit failure; `/audit` counts it under `ideas`); its agents' chats
  are readable by pane id (`/agents/:paneId/content`, `/agents/:paneId/prompt`) and through the idea routes below. The
  shephrd MCP tools that need a Workspace (`hierarchy`, `report_to_workspace`, …) answer an idea agent with 403.

| Method | Path | Does |
|---|---|---|
| GET | `/ideas` | `Idea[]`: note ideas and folder ideas together, newest first (`createdAt`), archived ones included (`archived` set: the apps hide them, see "Archiving ideas"). Also on the LAN. |
| GET | `/ideas/:id` | `Idea`; 404 for anything that isn't an idea (unknown, `..`, a dotfile, a symlinked folder, no IDEA.md). Also on the LAN. |
| POST | `/ideas` `NewIdeaRequest` | Makes the idea and starts its planning agent with Research under way (the checklist's first item, as `/pipeline` would) → `NewIdeaResult` `{idea, agentError}`. Name: `name` as given; without one, one Haiku call (`ideas/naming.ts`, aborted after 5 s) suggests a 1–3 word brandable name, and on any failure the description's first words minus the filler ("I want to build a tool which is…") are used, up to 6. The folder, IDEA.md's title and the agent's herdr tab all use that name. Folder name: a slug of the name, `[a-z0-9-]`, 1–48 characters, `-2`, `-3`… on a collision (a symlink of that name counts as taken), and its real path must be a direct child of the ideas folder. 400 for no `description` (≤ 20 000 characters), a `name` with `/`, `\`, `..` or NUL (≤ 120 characters), or an attachment that isn't one of `/ideas/uploads`' files (≤ 5). The folder gets `git init -b main` (no commit), `IDEA.md` (the name, the description's first paragraph as the pitch, the six unchecked items) and `docs/brief/DESCRIPTION.md` (the whole description) with the attachments copied next to it. The ideas folder is made when missing (inside home only). When the agent can't start (herdr down) the idea stays and `agentError` says why. Also on the LAN. |
| POST | `/ideas/uploads` | An image for a new idea or an idea chat: raw bytes, the same checks, cleaning and limits as `POST /workspaces/:id/uploads`, stored under `<dataDir>/uploads/_ideas/` → `UploadedImage`. Also on the LAN. |
| GET | `/ideas/:id/files/<path>` | An image (`png jpg jpeg gif webp svg`) or Markdown file inside the idea folder, with `Content-Security-Policy: default-src 'none'; style-src 'unsafe-inline'; img-src data:; sandbox` and `nosniff`. 404 for `..`, `.`, a dotfile anywhere in the path, another type, or a real path outside the idea folder (symlinks out). Also on the LAN. |
| POST | `/ideas/:id/agent` `StartIdeaAgentRequest` | Starts its planning agent (picking the idea up from its files) → `StartIdeaAgentResult` `{paneId, tabId, started}`; `started: false` when one is already running. `{restart: true}` closes the running tab and starts a fresh one. 503 when herdr is down. Also on the LAN. |
| GET | `/ideas/:id/chat?limit=&before=` | `SessionChat` `{paneId, …ChannelContent}` of its planning agent (paged like `/agents/:paneId/content`); live through `messages` for `paneId`. 404 when no agent is running. Also on the LAN. |
| POST | `/ideas/:id/messages` `{text, attachments?, clientId?}` | A message (`{ok, duplicate: true}` for a `clientId` already sent, not sent twice) to its planning agent; `attachments` from `/ideas/uploads`, one path per line after the text. A quick reply to one of the idea's cards answers it instead (`{ok, answered}`). 404 when no agent is running. Also on the LAN. |
| POST | `/ideas/notes` `NewIdeaNoteRequest` `{title, note?}` | Jots a note idea → `Idea` (`stage: "note"`). The title's first line is the title (≤ 120 characters), any further lines go before the note (≤ 20 000). 400 for no title or a non-string field. No folder, no agent. Also on the LAN. |
| PATCH | `/ideas/:id` `UpdateIdeaNoteRequest` `{title?, note?}` | Edits a note idea → `Idea`. 404 for no idea, 409 for an idea with a folder (only notes are edited here). Also on the LAN. |
| DELETE | `/ideas/:id` | Deletes a note idea → `{ok}`. Never a folder: 409 for an idea that has one, 404 for no idea. Also on the LAN. |
| POST | `/ideas/:id/start` | Starts a note's checklist → `NewIdeaResult`: a folder named from its title when that is short (≤ 4 words), else AI-named from the note like an unnamed `POST /ideas`, its note as the pitch and the brief, its planning agent with the PRD under way; the note is dropped and `idea.id` is the new folder name. 404 for no note. Also on the LAN. |
| POST | `/ideas/:id/rename` `RenameIdeaRequest` `{name}` | Renames the idea → `RenameIdeaResult` `{idea, previousName, tabsRenamed, tabError}`: the display name only (see "Renaming an idea"); the folder and id never change. Whitespace runs (newlines too) fold to one space; 400 for an empty or > 120-character name or a control character, 404 for no idea, 409 for a graduated one. A note idea's title is renamed. Also on the LAN. |
| POST | `/ideas/:id/suggest-name` | A name for the idea → `IdeaNameSuggestion` `{name, source}`: one AI naming turn over its description (≤ 5 s), else its first words (`source: "heuristic"`). Saves nothing. 404 / 409 as rename. Also on the LAN. |
| POST | `/mcp/ideas` `NewIdeaRequest` | `start_idea_from_description` from an agent in a herdr pane (`X-Shephrd-Pane`, any known agent) → `{id, name, root, agentPaneId, agentError}`. The headless Workspace agent has the same tool, and `jot_idea {title, note?}` (a note idea, as `POST /ideas/notes`). |

### Ideas pipeline (the checklist) and idea cards

`server/src/ideas/pipeline.ts` (+ `prompts.ts`, `estimate.ts`) runs an idea's items back to back, with no
pre-approval: Research → PRD → User flows → Screens → Landing page → Brand & design system, one after the other
(`ITEM_DEPS`). Screens come before the landing page so the page can show the real product; the brand comes last because
it is derived from the landing page. An older idea (no Research or Landing page line in IDEA.md) runs its four as
before: PRD → flows → screens, and Logo & branding beside flows (`LEGACY_DEPS`: it needs only the PRD). Each item starts the moment the items it depends on are done, and is checked in IDEA.md as soon as its
output exists; its files and IDEA.md are then committed in the idea repo (on `main` only: `idea: <item> done`). Item
status: `working` while its agent runs, `done` once its output is there, `failed` when its agent went away or could not
start (Retry). `review` is only ever left by an older version; the pipeline finishes such an item on its own. An idea
is driven once its checklist was started (an item done or with run state), unless it is archived or graduated.

Every step ends with an image (visual proof, `ideas/preview.ts`): `IdeaItem.preview` is its URL. A doc step's preview is
`<doc folder>/previews/<DOC>.png` (`docs/previews/PRD.png`, `research/previews/RESEARCH.png`): the flows and screens
agents draw it (a flow diagram, a screen map; HTML/SVG rendered off-screen with `qlmanage`), and when a step finishes
without one Shephrd renders a summary card of the doc the same way. The design system's is `design/brand/preview.png`
(the agent's brand sheet, else a card of DESIGN.md). The landing page's and the logos' are their first image. A preview
is a PNG of at most 8 MB (under the 25 MB publish limit), is committed with its step, never blocks it, and goes on the
step's failed (Retry) card as `media`. The Mac shows it as a thumbnail on the step's checklist row.

Review is optional: open any item's artifact or files, edit them, or `rerun` / `redirect` it (it is unchecked and runs
again; later items stay done), switch the brand (`1`/`2`/`3`), or draw the screen mockups. Only real blockers reach
"Needs you": a failed run (Retry card) and an agent stuck on a terminal prompt (`stuck:` card, #126/#153). An agent that
goes idle without its output (it stopped to ask) is told once, after 90 s, to decide for itself and write it.

- **Research, PRD, flows, screens**: the planning agent is prompted to write the item's path (IDEA.md's, else
  `research/RESEARCH.md`, `docs/PRD.md`, `docs/FLOWS.md`, `docs/SCREENS.md`; screens as `## S01 — Name` sections, which
  Shephrd counts). Research is desk research with the agent's web tools: competitors (a table), positioning gaps,
  target users, pains, jobs to be done, implications for v1 and sources. The PRD is told to build on it. A run starts when the
  items before it are done (or from `start` / `POST /ideas/:id/pipeline`); a file the agent wrote on its own for the
  next item is picked up too. Done = the file is over 300 bytes (SCREENS.md with at least one `## S…` heading),
  written after the run was asked for, **and** the agent is idle. Then it is published as an artifact (workspace id
  `ideas`, `IdeaItem.artifactId`) and checked.
- **Landing page**: the planning agent invokes the `/awwwards` skill (committed in the repo at `plugins/claude-code/skills/awwwards` and linked into `~/.claude/skills`; when it does not resolve the item fails with "awwwards skill not installed" and Retry runs it once it does) and builds the page in `landing/` (IDEA.md's path)
  from the research, PRD, flows and screens: a self-contained, static-exportable project, never on port 3000, with
  `landing/LANDING.md` (name, stack, how to run, sections, art direction) and full-page screenshots
  `landing/shots/desktop.png` (1440 px) and `landing/shots/mobile.png` (390 px), each under 8 MB. Done = LANDING.md over
  300 bytes and a real PNG `desktop.png`, both written since the run was asked for, and the agent idle. Shephrd then
  adds `landing/.gitignore` if there is none (node_modules, build output), writes `landing/shots/index.html` and
  publishes `landing/shots` (`kind: mockup`), unless the folder is over the artifact limit (25 MB): then it is not
  published and the item's `detail` says so; a failed publish is reported the same way. The item's `files` are only
  LANDING.md and the shots (never the source or node_modules), and its `media` are the screenshots. The commit takes
  the whole `landing/` folder under its `.gitignore`.
- **Mockups** (optional, `mockups` once Screens is done): a Codex tab in the `Ideas` workspace (`codex --no-daemon -c
  check_for_update_on_startup=false`, cwd the idea folder, stamped `shephrd_idea_job=<id>`, not `shephrd_idea`) draws
  `design/screens/<S01>-<slug>.png` per screen with `$imagegen`, phone-portrait `1024x1536` (or desktop/web landscape
  `1536x1024` when SCREENS.md and the PRD talk more about web/desktop than phone/mobile; portrait on a tie; the gallery
  keeps each image's aspect ratio); `IdeaItem.progress` counts real PNGs written since it
  started. At the end `design/screens/index.html` is written and published (`kind: mockup`, becomes the item's
  `artifactId`). It never blocks the checklist.
- **Brand & design system** (an idea with a landing page) runs in two halves (`StoredItem.phase`): first the planning
  agent extracts the brand from the landing page's source, copy and screenshots into `design/brand/DESIGN.md` (name &
  voice, colour, typography, spacing, radii, elevation, motion, components, imagery, logo direction), `tokens.json`
  (valid JSON with at least one `#RRGGBB` colour) and `tokens.css` (CSS custom properties). When the three are written
  and the agent is idle, DESIGN.md is published as the item's artifact and committed (`idea: Design system`), and the
  logos start on Codex: three marks for that one brand (its name, palette and type; they differ only in the mark's
  concept), in the same `option-N/` shape as below, applied the same way. `reroll` redraws only the logos; `rerun`, or
  `redirect` with a note, redoes the design system first; `retry` picks up the half that failed.
- **Logo & branding** (an older idea; the logo half above): a Codex tab writes `design/brand/option-{1,2,3}/{brand.json,brand.md,logo.png}`, each option a
  new product name of its own (never the working title or a variant of it; `brand.json.name` is that name alone) with
  its tagline, palette, type and logo (the prompt says to copy the image out of `$CODEX_HOME/generated_images/…` to that
  exact path), and `"recommended": true` on the one it would pick. When all three are there, the recommended one (else
  option 1) is applied: `design/brand/CHOSEN.md` (naming the two alternatives), `brandChoice`, the item checked, the
  Codex tab closed. `1`/`2`/`3` switch later (`idea: Logo & branding switched to option N`); `reroll` / `redirect`
  draw new options.
- **Other logo layouts, stuck, `recheck`** (`ideas/brand-normalize.ts`): the prompt demands exactly `option-{1,2,3}/` with
  `brand.json`, `brand.md` and `logo.png` (an SVG alone does not count), but a Codex agent sometimes leaves numbered
  folders (`01-thread/`, each with `mark.svg`, `mono.svg`, `DESIGN.md`, tokens) or loose SVGs plus a `logo-options.html`.
  When the options are incomplete and the agent is idle (or its tab is gone), Shephrd **normalises** them: numbered
  folders (by number) then loose SVGs (by file name, variants like `-mono`/`-dark` last) fill the lowest empty
  `option-N/`; the logo is copied, or an SVG is rendered to a 1024 px `logo.png` with `@resvg/resvg-js` (prebuilt, no
  browser; a render that fails leaves the slot empty). `brand.json` is built from what is there (name from the folder, the
  HTML's `alt` or the file name; tagline and palette from the folder's DESIGN.md/tokens, else `design/brand/`'s, else the
  SVG's colours) and lists the vector next to the PNG (`"logo": "logo.png"`, `"svg": "logo.svg"`, `"normalized": true`,
  `"source"`). Only copies and new files: originals stay, and a valid `option-N` is never overwritten. If nothing under
  `design/brand/` changed for 20 minutes (`BRAND_IDLE_MS`: Codex draws a logo in about 2–5 minutes, so three take at most
  15) and the options still are not complete, the item is `failed` with `IdeaItem.stuck {expected, found}` (the
  actual paths) and `detail` "Stuck: expected design/brand/option-{1,2,3}/{brand.json,logo.png}; found …". A failed
  logos run is also re-checked on every tick, so files that appear later complete it. `POST /ideas/:id/answer
  {item: "brand", choice: "recheck"}` normalises now and completes from the files that are there, without redrawing (409
  `stuck: expected …, found …` when it cannot; also 409 for another item, a done one, or the design-system half); `retry`
  on a failed logos run tries the same first and only then draws again.
- **Estimate** (`IdeaEstimate`, `Idea.estimate`): images = 3 logos (+ N screens for mockups), 45 s each, ≈ $0.05/image
  API-equivalent; `billing` is `chatgpt-plan` when `~/.codex/auth.json` has `auth_mode: "chatgpt"`, else `api-key`.
  The idea shows it as one line, e.g. "3 images · ~3 min · ChatGPT plan quota".
- **Cards** are `AttentionItem`s that belong to no Workspace: `workspaceId: "ideas"`, `ideaId`. A failed run's card is
  `idea:<ideaId>:<item>`, `kind: approval`, one option `retry`; a stuck agent's is `stuck:<ideaId>:<prompt id>`,
  `kind: blocked`. Pushed as SSE `{type: 'attention', workspaceId: 'ideas', items}` (so they notify like any card) and
  listed by `GET /attention/ideas`. `retry` also works through `POST /attention/outcome` with the card id. A message to
  the idea's agent in the card-reply format (`Re: <title> (approval idea:<id>:<item>) — <option label>`) answers the
  card instead. There are no approval, go-ahead or pick cards.
- **Restart**: state is IDEA.md + the `ideas` row; a run whose pane is still alive is watched again (never a second tab),
  a planning agent that was restarted is followed to its new pane, a gone Codex tab fails the run (Retry). An item an
  older version left in `review` or behind the logo go-ahead (`gate`) continues on the first tick after the deploy.

| Method | Path | Does |
|---|---|---|
| GET | `/attention/ideas` | The open idea cards, `AttentionItem[]` (newest first). Also on the LAN. |
| POST | `/ideas/:id/answer` `{item, choice, note?}` | An action on an idea's item (a card's Retry, or the idea page's buttons) → `{ok, item, status, sentTo}`; the items it unblocks start too. `item`: `research` `prd` `flows` `screens` `landing` `brand` (409 for `research` / `landing` on an older idea, which has no such step). `choice`: `start` (its dependencies done), `retry` (a failed run), `rerun` (a done or failed item runs again; done is unchecked until the new output is there; the brand draws new options), `redirect` (the same with a `note` sent to the agent; required for brand), `mockups` (Screens done), `1`/`2`/`3` (switch the brand), `reroll`, `recheck` (the brand's logos only: normalise the files under `design/brand/` and complete from them, see "Other logo layouts"), and `approve` / `approve-mockups` (only for an item an older version left in review). 400 for an unknown item/choice (`skip` is gone) or a non-string note, 404 for no idea, 409 when the item's state doesn't allow it (a dependency not done, already running, not run yet). Also on the LAN. |
| POST | `/ideas/:id/pipeline` | Starts the first item that isn't done and whose dependencies are (a failed one is retried); the rest follow on their own → as `/answer`. 409 when all are done, or for a note idea (start it with `/ideas/:id/start`). Also on the LAN. |

### Archiving ideas

`server/src/ideas/archive.ts`. So the Ideas list stays focused, ideas are archived on their own. **Archived means
hidden, never deleted**: the only change is a row in Shephrd's store (`idea_archive` table); the idea's folder in the ideas
folder and every file in it stay exactly as they are, and nothing is moved.

- **When.** A sweep runs 30 s after the server starts (once herdr has been read) and then every hour. It archives an
  idea that is not archived yet and
  - **graduated** (`graduatedTo` set: it became a Workspace) → `reason: "graduated"`, or
  - had **no activity for 5 days** → `reason: "stale"`.
- **Last activity** (`Idea.lastActivityAt`, what the 5 days are measured from; never the creation time) is the newest of:
  1. the idea's `IDEA.md` modification time (an item checked off, the agent or you editing it);
  2. the modification time of any file its checklist items point at (`docs/PRD.md`, `docs/FLOWS.md`, `design/brand/…`);
  3. its last agent turn: the newest activity of any of its agents in the `Ideas` herdr workspace (planning agent or a
     Codex job, `shephrd_idea` / `shephrd_idea_job`), i.e. a transcript write or a status change Shephrd saw. Written
     to the store every minute (`last_agent_at`), so it still counts after the pane is gone;
  4. for a note idea, the note's last edit (`updatedAt`).
  An idea with nothing on record at all is left alone.
- **Agents.** Archiving stops the idea's agents that are `idle` or `done` (their herdr tab is closed). A `working` or
  `blocked` agent is left running.
- **Bringing one back.** `POST /ideas/:id/archive {archived: false}` clears the flag and sets `unarchivedAt`; the sweep
  then leaves the idea alone for 5 days from that moment, whichever rule would apply (a graduated idea included). Its
  stopped agent is not restarted: `POST /ideas/:id/agent` starts it again. The Mac's ⌘K lists every idea, archived ones
  tagged "Archived"; picking one unarchives it and opens it. Each idea also has Archive / Unarchive by hand (Mac: its
  row's context menu and its page; iPhone: a long-press on its row and the idea page's ⋯ menu). The apps show archived
  ideas only under an "N archived" footer below the list.
- **Wire.** `Idea.archived` `{at, reason: "graduated" | "stale" | "manual"}` (null when not archived), `Idea.unarchivedAt`,
  `Idea.lastActivityAt` (all ISO 8601; absent from older servers). An archive change goes out as the SSE `ideas` list.
- **Dry run.** `node server/scripts/ideas-archive-dry-run.ts` prints what the first sweep would archive, archiving and
  stopping nothing: it copies the store to a temp folder, only reads the ideas folder, and asks herdr for its snapshot.

| Method | Path | Notes |
|---|---|---|
| POST | `/ideas/:id/archive` `ArchiveIdeaRequest` `{archived}` | `true`: archive it now (`reason: "manual"`), stopping its idle agents → `Idea`. `false`: bring it back (`unarchivedAt` = now) → `Idea`. 400 when `archived` isn't a boolean, 404 for no idea. Also on the LAN. |

### Renaming an idea

`server/src/ideas/rename.ts`. An idea started before #165 can be stuck with its whole first sentence as its name; Rename
fixes that by hand, and "Suggest a name" asks for the same AI name a new idea gets.

- **What changes.** The display name, everywhere it is shown: IDEA.md's first `# ` heading (every name is read from it,
  so the Ideas list, ⌘K and the prompts the pipeline sends next all follow), committed on `main` as
  `idea: rename to "<name>"` (only IDEA.md, like the pipeline's own commits), and the labels of the idea's herdr tabs
  in the `Ideas` workspace: its planning agent's (`<name>`) and its Codex jobs' (`<name> · brand`). A rename that changes
  nothing commits nothing. A tab that can't be relabelled (herdr down) doesn't undo it: `tabError` says so.
- **What never changes.** The folder and the id (its slug). The id keys the store, the archive, the pane stamps
  (`shephrd_idea=<id>`), its artifacts and every `shephrd://idea/<id>` link, and an agent may be working in the folder.
  So a rename is safe while the idea's agents run, and old paths keep resolving because they never move. The folder
  gets its final name when the idea graduates (`destinationFor` slugs the name at that point).
- **Suggest a name.** `POST /ideas/:id/suggest-name` runs `aiNamer` (`naming.ts`, as for an unnamed new idea, #151/#165)
  over the idea's original description (`docs/brief/DESCRIPTION.md` without its title line or attachments, else the
  pitch; a note's title and note). It is never saved: the apps put it in the Rename field to keep or edit. When the
  model can't answer (no login, a timeout, a reply that isn't a short name) the name is the description's first words
  with `source: "heuristic"`, and the apps say AI naming wasn't available.
- **Apps.** Mac: "Rename" and "Suggest a name" on the idea page's title block and in its sidebar row's context menu.
  iPhone: the same two in the idea page's ⋯ menu and on a long-press of its row. Both open a Rename sheet.

### Graduating an idea to a Workspace

`server/src/ideas/graduate.ts`. A finished idea (every item of its checklist done: 6/6, or 4/4 for an older idea) becomes a real Workspace:

1. Its tabs in the `Ideas` herdr workspace (the planning agent, any Codex job: `shephrd_idea` / `shephrd_idea_job`)
   are closed first — an agent whose cwd moves away breaks.
2. Everything is committed on `main` as `idea: graduate` (a repo on another branch is refused, 409; with no git
   identity set the commit is made as `Shephrd`).
3. The folder is **moved** to `~/Documents/code/<slug>` (`SHEPHRD_PROJECTS_DIR`; a slug of the idea's name, `-2`, `-3`…
   when the name is taken, a symlink counts as taken; real path inside home; never the ideas folder). `rename`, or
   across volumes copy, check the copy lists the same files and sizes, and remove the original (a copy that doesn't
   match is removed and nothing moves). Why move and not copy: the repo is the one source of truth from then on, and
   the experiments folder keeps only live ideas.
4. `graduatedTo {workspaceId, root, at}` and the idea as it was (`root` = its new folder, no agent, no media) are kept in
   the `ideas` table, so `GET /ideas` still lists it as graduated after its folder left (a server restart included), and
   a new idea never takes its id.
5. The Workspace opens (`Fleet.openWorkspace`: the checks of `POST /workspaces`; a repo already open is used as it is).
   The herdr `workspace.created` hook auto-starts its headless Workspace agent; graduation waits for it (≤ 20 s, never a
   second one), then sends it a brief: where IDEA.md, the research, PRD, flows, screens, landing page, design system and brand files and the chosen brand are
   (paths, not copies).
6. A decision card on that Workspace agent's chat: "Create a GitHub repo for <name>?" — `Create private` (recommended) /
   `Not now`. The pick reaches the Workspace agent as a chat reply; its brief tells it to run `gh api user/orgs` first
   and only then `gh repo create … --private --source . --push`. Nothing is created without that pick.

Steps 1–4 happen together or not at all. A failure after the move (herdr down) comes back as `error` with
`workspaceId: null`; posting again picks up at step 5.

| Method | Path | Notes |
|---|---|---|
| GET | `/ideas/:id/graduate` | `GraduateIdeaPreview` `{destination, ready, reason}`: where it would move and why it can't yet (an item still open, already graduated). 404 for no idea. Also on the LAN. |
| POST | `/ideas/:id/graduate` | Graduates it → `GraduateIdeaResult` `{idea, root, workspaceId, card, error}`. 409 when an item is still open, it is already graduated, or isn't on `main`; 404 for no idea. One run per idea at a time. Also on the LAN. The MCP tool `graduate_idea {id}` (plugin and headless Workspace agent) does the same. |

## Transcripts

`ChatMessage.tools[]` carry `id`, `state` (`pending` → `ok`/`error` once the result is read) and `detail` (`ToolDetail`:
shell command + trimmed output, edit before/after, write, read, search, todos, agent, web, mcp), built in
`server/src/transcripts/tool-detail.ts` for Claude Code, OpenCode, Codex and Devin tool names. A `messages` event re-sends any message whose
calls changed state. A call whose result held images (a Read of a .png, a screenshot tool) also carries `images: [{url, width?, height?}]`: the server stores each (png/jpeg/gif/webp, ≤ 10 MB, at most 4) in the media store and `url` is the same read-only `/api/media?path=` URL chat images use, so no route changed.

A message you send while the agent is mid-turn is absorbed into that turn, and Claude Code logs it only as a
`queued_command` attachment, never as a `user` line. The tracker reads that attachment as a `user` message at the point it
was absorbed, so it shows in the chat (and the app's optimistic bubble finds its echo).

### Replies (`ChatMessage.replyTo`)

No new route. A reply is sent through the existing send routes (`POST /workspaces/:id/agent/messages`,
`POST /agents/:paneId/prompt`) as plain text with a one-line header the receiving agent reads:

```
[reply to <message id>] "<one-line quote, at most 140 characters>"
<your text>
```

A reply to a Needs-you card sent to the Workspace agent keeps the older `Re: <title> (<kind> <item id>) — <text>` (the
decision-card matcher reads it). When the transcript is read back, either header on one of your messages is taken out of
`text` and returned as `replyTo: ReplyRef` `{id, quote}`, so `text` is what you typed and the apps draw the quote above
the bubble (tap it to scroll to `id` when that message is loaded). Code: `server/src/transcripts/reply.ts`.

### Replies on a Needs-you card go to the Supervisor

`POST /workspaces/:id/agent/messages` with a card reply (`Re: <title> (<kind> <card id>) — <text>`) for an open card of that
Workspace: when the text is not one of the card's own choices (a typed reply or question) and the Supervisor is `on`, it is
delivered to the Supervisor chat (the `Re:` line, then the card's title, kind, Workspace, summary, request/PR/Session refs and a
card-scoped instruction id `card-<hash>`), not to the Workspace agent: `MessageSendResult.via: "supervisor"`. A repeat of the same
`clientId` (or the same words within 60 s) answers `duplicate: true`. Off or Read-only, or a Supervisor that refuses the turn
(daily cap): it goes to the card's agent as before. A button pick, `POST /attention/dismiss` and `POST /attention/outcome`
resolve the card as before and the Supervisor gets a short `[report]` line afterwards (nothing while it is Off).

### Shephrd's own turns (`ChatMessage.notice`)

A `user` message Shephrd wrote, not you, carries `notice` (`ChatNotice`). `kind` is the tag set where Shephrd sent it
(`systemTurn` in `server/src/transcripts/notice.ts`):

| `kind` | What it is | The apps show |
|---|---|---|
| `report` | a `[report]` (Session reports, routines, decisions) | consecutive ones as one "📥 N updates read" chip |
| `reminder` | a `[reminder]` that fired (incl. the Session health check) | "⏰ Reminder: <title>" |
| `compaction` | the continuation summary after a context compaction (Claude Code's `isCompactSummary` line; its opening words for history) | "Context compacted" |
| `shephrd` | a `[shephrd]` prompt: a scheduled run or review, an alignment interview | its `title` |

Also a one-line `summary`, `body` (the text without its tag), and when the text names one, the Session's `name` and
`tabId`; a reminder or `[shephrd]` prompt also has its `title`. Tapping a chip opens `body`. Every route that returns a transcript
(`/agents/:paneId/content`, `/workspaces/:id/agent`, `/sessions/:id/chat`, `/closed-sessions/:id/content`) and the SSE
`messages` event set it, so the Mac and the iPhone fold the same turns into the same row. `text` is unchanged.

### Messages between agents (`ChatMessage.relay`)

A `user` message another agent sent this one carries `relay` (`ChatRelay`: `from`, `body`) instead of a notice, and
both apps draw it as a labeled message block ("Workspace agent → Mirror reattach", an accent rule, folded to its
first lines with "Show more", selectable and copyable), not your bubble and not a chip:

| `from` | Its tag (what the agent reads) | Sent by |
|---|---|---|
| `workspace-agent` | `[from the Workspace agent] …` | `send_to_session`, `/mcp/message` (`message_project`), a reopen with a prompt |
| `project-agent` | `[shephrd] Message from your Project agent: …` | a Project agent's message to its Worker (`hierarchy/worker-control.ts`); a relay, not a `[shephrd]` notice |

`body` is the text without its tag. Parsed once on the server (`relayOf`, `withNotice` in
`server/src/transcripts/notice.ts`) on the same routes as `notice`; the tag stays in `text` and in what the agent
receives (the skills and `typedByUser` key on it). Both apps draw a relay as one quiet, collapsed notice line
("Received a message from Workspace agent"), the body one click away; the sender's chat draws its `send_to_session` /
`message_project` calls as the same line ("Sent a message to …"), from the call's input. Older apps ignore `relay`; a newer app reading an
older server falls back to the tag.

### When a fact reaches the Workspace agent

What Shephrd sees itself (`workspace-agent/report-router.ts`) is sent as a `[report]` by kind: after 1 s when somebody waits
(a blocked agent, a question, a permission, a Worker blocked, a tab that won't reattach), 5 s for a turn end or a PR, 45 s for
failing tests or a deleted box. Bookkeeping (tabs, Workers, commits, pushes) starts no turn: the next turn reads it in its
context, or it comes as one `[report]` after 10 minutes. It waits in SQLite, so a restart loses none.
Agents' own reports, reminders, routines and the user's actions are always sent at once. `<dataDir>/report-router.json`
`{"decider": "off" | "shadow" | "on"}` (or `SHEPHRD_REPORT_DECIDER`) asks a small model about a `progress` / `started` /
`update` report that asks for nothing: `shadow` (the default) only logs the answer, `on` lets a clear `digest` within 3 s wait for the next turn.

### Message acks (`ChatMessage.ack`, Workspace agent chat only)

Every message you send to the Workspace agent carries `ack: MessageAck` (`server/src/transcripts/ack.ts`), so a turn that
answers with tool calls only (a `send_to_session`, no text) no longer looks ignored. `[report]` / `[reminder]` turns and
every other pane's messages have none.

| Field | Meaning |
|---|---|
| `state` | `working` while its turn runs (the app shows "Seen"), `done` once it ended (👍), `error` when the turn failed. |
| `kind` | `replied` (the turn wrote text: no extra line), `sent` (`send_to_session`: "👍 Sent to …"), `started` (`spawn_session`: "👍 Started …"), `noted` (other tools or nothing: "👍 Noted"); null while working with nothing done yet. The first Session action in the turn decides it. |
| `targets[]` | `{ref, label}`: the tab id from the tool's result (`sent` / `orchestratorId`; the input's `session` when the call failed to resolve) and its name, resolved only among this Workspace's own tabs. Only for `sent` / `started`. |
| `error` | Why it failed: the API error text in the turn, or the agent's `error` for the newest message. |

A message's turn is the messages after it up to the next `user` line; once one exists it is `done` (or `error`). The newest
message's state follows the agent's live `status` (`starting`/`working`/`waiting` → `working`; `error`, or idle with an
`error` → `error`). A `messages` event re-sends a message whenever its ack changes, with no new transcript line needed.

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
`shephrd://alignment/<id>`, `shephrd://meeting/<id>`, `shephrd://artifact/<id>` (opens the in-app viewer) and
`shephrd://attention?id=<cardId>&workspace=<id>` (a Needs-you card on top of its Workspace agent tab; a notification click)
and `shephrd://idea/<id>` (the idea's page, a note's too). The iPhone app opens `shephrd-mobile://idea/<id>` (Overview →
Ideas → that idea), or the launch argument `--open-idea <id>` (simulator screenshots). The herdr plugin's "open" action uses `shephrd://orchestrator/<focused tab>`.

## Keeping Needs you current

`server/src/workspace-agent/card-targets.ts` and `attention.ts`. A card never opens a 404:

- **Where Open goes.** Each card's tab is resolved against the live fleet every time the list is built, served
  (`GET /workspaces/:id/attention`) or the fleet changes (SSE `attention` is pushed at once on a `state` event, before the
  slower rebuild). A live tab keeps its pane (its Lead, a blocked Worker, the pane holding a prompt), else its Lead. A
  tab that was closed and reopened (`closed_sessions.reopened_as`, followed as a chain) is followed to the new tab; else
  the card's request's newest live Session. With nothing live, `orchestratorId` and `paneId` are null and
  `AttentionItem.closedId` names the closed Session: Open shows its transcript (`GET /closed-sessions/:id/content`) with
  Reopen. With nowhere to go, `open` is dropped from `actions`.
- **Delivered work leaves.** A `plan` / `ops` / `answer` card (`outcome:<requestId>`) goes when it is decided, or when its
  Session closed as done (`outcomes.ts` `closeReady`: an ops result that needs no step from you, an answer, an approved
  plan). An undecided plan or an ops step still yours stays, opening the transcript. A `done` ("X is asking you") card
  whose Session closed is deleted.
- **Decisions answered in your own words.** A Session's `ask:` card stays until answered. A message typed into that
  Session's own chat (`POST /sessions/:id/messages`, `/orchestrators/:id/message`, or `/agents/:paneId/prompt` on its
  Lead) answers its newest open decision as `reply`, whatever the words. The Workspace agent's chat still needs a tagged
  reply or an exact choice.
- **When it is re-evaluated.** Within about a second of: a message to a Session (chat, Reply, `send_to_session`, an
  answered prompt: `phase.ts` `markActed` → `onActed`); a transcript change in a card's pane (a report, a commit, a
  push, a PR, a turn's text: SSE `messages`); any fleet change (a turn ending, a prompt answered in the terminal, a tab
  closing or reopening, a request or plan update). Plus the 60 s PR refresh. One Workspace's failed rebuild no longer
  leaves the others stale.
- **Cleared cards.** `workspace-agent/cleared.ts`. The server takes a card off Needs you by itself, and keeps it in the
  history (`attention_cleared`, 7 days, at most 50 per Workspace) with a line like "Merged #155 · auto-dismissed":
  a PR card, a Session's question (`done`) or a chat card whose PR merged, once every PR it covers is merged (a
  Session's linked PRs, a chat card's named PRs; until then it carries the next open one); and a Session's question
  whose request is done or cancelled, or a chat card whose request is cancelled; and a card a newer one covers
  ("Superseded by “…”", `supersededBy`; see "One card per piece of work"). It is seen on the live PR-status read
  (`/attention/pr-status`), on every rebuild, after a card's Merge and after the agent's `merge_pr`. A blocked card (a
  live prompt) never clears this way (it keeps a "✓ Merged" / "Closed" card until dismissed). A PR closed without merging,
  by anyone, clears its cards the same way ("Closed #155 · auto-dismissed"; "Merged" when every covered PR merged). A
  feedback card clears once its fix's request is done or its fix PRs merged, or when triaged invalid / duplicate ("No fix
  needed"); and the Workspace agent can clear any card with `resolve_card` ("Resolved by the Workspace agent: …"). A cleared card is recorded
  as dismissed, so it never comes back, and one you had dismissed yourself is never added to the history. The
  `attention` event that drops it carries `cleared`, so the apps take it off live and list it under "Cleared (n)".
- **Snoozed cards.** `workspace-agent/snooze.ts`. A snoozed card (`POST /attention/snooze`) is built like any other on
  each rebuild, then left out of the list and published as `snoozed` while its `attention_snoozed` row holds. The row
  keeps what the card looked like when snoozed (title, a `done` card's turn or the delivery's time, the PR's
  `state:checks:review`); a rebuild that finds any of it changed deletes the row and the card shows again. A PR that
  can't be read right now, or a blocked card whose question isn't parsed yet, is not a change. You messaging
  its Session (`onActed` with `byUser`) deletes its rows outright; a report or the Workspace agent's own nudges don't.
  A chat decision keys on its choices, not its wording, so `updates` rewording it keeps the snooze. A row also keeps the
  card's `subject` (workspace, kind, Session, PR): a card with no row whose subject matches a row whose card is gone
  (re-raised under a new id) adopts it, and `Attention.supersede` hands a row to the card that covers it (`adoptSnooze`).
  A card that wakes is recorded in `attention_woke` and published with `woke: true` until it leaves the list. The feed re-arms a timer for the
  soonest `until`, so a card wakes on time, not on the next minute tick.

- **Cross-repo PRs.** A PR a Session's plan lists that is in another repo is carded in the open Workspace that owns that
  repo (`originWorkspaceId` is the Session's Workspace; `orchestratorId` a tab there), where Merge passes the scope
  check. With no such Workspace open the card stays where it is, with `mergeBlocker` `other repo` and no Merge.
  `/attention/merge` still refuses any PR outside the card's Workspace repo.

## Agent recovery

`server/src/workspace-agent/recovery.ts`, table `attention_recovery`. A card's action that fails for a reason its Session
can fix goes to that Session, once, before it goes to you. `AttentionItem.recovery` (`AttentionRecovery`) says where it stands.

- **What starts one.** A pressed Merge that was refused or failed (any card with a PR), a pressed Fix conflicts / Fix
  checks, and by itself an open PR card that shows conflicts, failing checks or `other repo`, when a live Session that is
  not busy owns the PR. `SHEPHRD_AUTO_RECOVERY=0` turns off the by-itself ones. At most 3 of those run at once per
  Workspace, one per Session. Drafts, dismissed and snoozed cards, network errors and unreadable PRs start none.
- **Routing** (`routeOf`): repair (`conflicts`, `checks-failing`, `behind`, `draft`, `branch-rules`, `refused`,
  `foreign-repo`), wait (`checks-pending`: no message to anyone), you (`review`, `auth`).
- **Which Session.** Only in the Workspace the work came from: the live one on the PR's branch, else the one whose request
  opened the PR, else the one whose plan lists it; for something you pressed, else the card's own if it opened the PR or
  its decision names it. Never one that only mentions the PR. A closed one is reopened only for something you pressed.
- **Once.** The row is claimed in SQLite before anything is sent, and a PR has at most one active row (unique index), so
  polls, repeated taps, two apps and a restart send nothing more. A claim left by a crash counts as sent.
- **The message** carries the card, PR, repo, Workspace, request, Session, failure, the tool's output (redacted, quoted as
  data) and the limits: that PR only, and no approval to merge, deploy or change rules.
- **Status.** `fixing` and `waiting` cards are in the event's `recovering`, not in `items`: no badge, no push, always
  listed. `fixed`: the check that failed now passes on GitHub; the card is back in `items` with Merge, which is never
  pressed for you. `needs-you`: back in `items` with `reason`, `tried` and `userAction`, and one notification.
- **It comes back to you** when the Session's turn ended and the check still fails 2 minutes later, after 60 minutes (2
  hours for running checks), when the message can't be sent or the Session is gone, when it reports `blocked`
  (`report_to_workspace`: `needs` becomes `userAction`; with several PRs in hand, the one the report names, else the latest), or when the same failure returns after 2 fixes in a day. If the
  Session raised a decision card instead (`choices`), that card is the one shown and this one stays in `recovering`; your answer
  puts it back to `fixing` with a fresh deadline.
- **After that** nothing is sent again by itself. Pressing Fix tries once more; the check passing clears it. A
  sign-in stays until a Merge gets further. A row whose Workspace is gone for 10 minutes lets go of its PR.
- **On the wire.** `AttentionMergeError.recoveryId` is set when the failed Merge is in a recovery: the apps show the card's
  `recovery` then, and the error line with Retry only when it is null.

## Needs-you notifications

`server/src/notify/`. Every SSE `attention` list goes through the `Notifier` (`notifier.ts`), which keeps the card ids it
has seen per Workspace and makes one `AttentionNotification` `{cardId, workspaceId, kind, title, body, orchestratorId,
at}` per **new** card id: never for a re-render of the same card, never for the cards in a Workspace's first list after
the server starts (they already existed), and not for a card that went away and came back within 3 minutes (a blocked
card hidden while its Session works for a moment). A grouped answer card counts each answer in it by its own id, so
folding or unfolding answers never notifies twice. A snoozed card (the event's `snoozed`) is forgotten while it sleeps, so it never
pushes then and notifies exactly once when it wakes; one you unsnoozed yourself comes back named in the event's `quiet`
and makes no notification. `title` is the kind and a short subject ("Decision · Postgres or
SQLite?", "PR ready · Review …", "Blocked · …"), `body` one line. Each one goes out twice:

- **Mac:** SSE `notify` `{notification}`. The app posts it with `UNUserNotificationCenter` (a banner even in front);
  clicking it opens `shephrd://attention?id=<cardId>&workspace=<id>`. Settings → General → "Notify me when something
  needs me" mutes that Mac. The app asks for permission on first run (only in the bundled `build/Shephrd.app`).
- **iPhone:** an APNs push to every paired device that registered a token (`POST /api/lan/push`), isn't muted, revoked
  or expired. Payload `{aps: {alert: {title, body}, sound: "shephrd-notify.caf", thread-id: workspaceId, category: "NEEDS_YOU"}, cardId, workspaceId}`
  (the category carries the phone's "Call about this" action: a call with that Workspace, the alert title as its `topic`),
  `apns-collapse-id` = the card id (hashed past 64 bytes). A `BadDeviceToken` is retried once on the other gateway (and
  the device's gateway updated); a dead token (410, `Unregistered`, `BadDeviceToken` on both) is forgotten.
- **Sound:** every notification, on both, plays Shephrd's own chime, `shephrd-notify.caf` (bundled in both apps;
  `NOTIFICATION_SOUND` in `server/src/notify/wire.ts`, `ShephrdSound` in the apps). A build without the file plays the
  system sound. The file is generated by `assets/sound/compose-notification.mjs`.

**APNs key.** An APNs auth key (developer.apple.com → Keys → + → Apple Push Notifications service; not the App Store
Connect API key) in `<dataDir>/apns.json` `{"keyPath": "/abs/AuthKey_XXXXXXXXXX.p8", "keyId": "XXXXXXXXXX", "teamId":
"Y3W79DFARC"}` (optional `"topic"`, default `app.shephrd.mobile`), or `SHEPHRD_APNS_KEY_PATH` / `_KEY_ID` / `_TEAM_ID` /
`_TOPIC`. Never in the repo. Without it nothing is pushed and `LanPush.configured` is false. The provider JWT (ES256) is
cached 45 minutes; the key itself is never logged, and failures log the device id and APNs' reason only.

## Session todo lists

Every Session carries a living todo list the agent maintains (the Session brief says: write it first, keep it true,
decline with a reason, never report delivered with items open). It is first-class state in `shephrd.db`
(`store/session-todos.ts`, by tab id, kept after the tab closes and copied to the new tab when the Session is reopened), carried on `Orchestrator.todos` in `/state` and the SSE
`state` event, and shown on the Mac (the Session's right column) and the iPhone (the Session page's **Todos** sheet).

`SessionTodo`: `{id: "s1"…, title, status: pending | in_progress | done | declined, declinedReason, parentId (one level of
subtasks), addedBy: agent | orchestrator | user, log: [{at, by, text, subtaskId}], createdAt, updatedAt, completedAt}`.

MCP routes (`/api/mcp`, caller's pane in `X-Shephrd-Pane`; cloud boxes call the same tools through `calls.ts`):

- `POST /todos/list {session?}` → `{session, name, open, todos}`.
- `POST /todos/add {title | titles, parent?, session?, fromUser?}` → `{added: [ids], open, todos}`.
- `POST /todos/update {id, status?, note?, subtask?, title?, session?, fromUser?}`: `note` goes in the log; `subtask` (with a
  note) records which subtask did the work; a parent can't be `done` while a subtask is open; reopening clears `completedAt`
  and the decline reason.
- `POST /todos/decline {id, reason, session?}`: the reason is required (400 without); open subtasks are declined with it.
- `POST /todos/split {id, titles, session?}`: adds the subtasks and moves a `pending` item to `in_progress`.

Scope: a Project agent reads and writes its own list (`session` naming another is 403); the Workspace agent passes
`session` (tab id, Lead pane or name) for any Session in its Workspace (404 otherwise), and has the same five tools in
its own tool set (`todo_*`, `session` required). A change to another Session's list is typed into that Session's pane and
posted to the Group chat. `addedBy` comes from the caller (`agent` for its own list, `orchestrator` for another's) and is
`user` when `fromUser: true`. A Worker gets 403. At most 200 items.

`POST /mcp/report` with status `delivered` or `done` is refused (409, naming the items) while any item is `pending` or
`in_progress`; a Session with no list is not blocked. Only those two statuses are checked: **`pr-opened` is not gated**
(a `pr` Session can open its PR and report it with items still open; so can `progress`, `blocked` and every other
status). A Worker's report is never gated: it is checked against no list (its Project's is not its own, and the todo
tools are 403 for it).

Reopening a closed Session (a new tab, so a new id) copies the closed tab's list to the new tab, so its open items still
show and still gate its report. Each item's `log` keeps its latest 50 lines. `/state` reads the lists of live tabs only.

## Closed Projects and Sessions (closing is reversible)

Closing never asks and never loses work. Before anything is closed, `closeSession` records it: name, folder, branch, the agent's own session id, request and PRs. A worktree is removed only when everything in it is on the remote; otherwise it stays on disk. Whether a tab is in its own worktree is git's answer, not the pane's stamp, and one another tab is in stays. A Project or Session closes automatically once it has been idle for 60 s, nothing is running, it has at least one PR, none is open, and every merged one went into the default branch. A reopened tab is never auto-closed again. Each Workspace in `/state` carries `closedSessions` (newest first, max 25).

**Leftover worktrees.** On start and hourly the server removes Session worktrees (`<dataDir>/worktrees/<repo>/<branch>`) whose work is over: Session closed and not reopened, or a merged PR whose head is that commit; with no pane or process in it, nothing uncommitted, every commit on a remote (or on a merged PR's local branch), no ignored file that can't be made again, not locked, and 24 h untouched. The branch is never deleted. The rest go on one "Needs you" card per repo (`worktrees:<root>`, kind `system`, action `dismiss`) with why each stays. `SHEPHRD_WORKTREE_SWEEP=0` turns it off.

**Scratch folders.** Claude Code gives each session a folder for temporary files, `<temp>/claude-<uid>/<folder>/<session id>/` (`scratchpad`, `tasks`, `images`) and in newer versions `<temp>/claude-<uid>/s/<12 digits>/scratchpad` (the digits are a hash of the session id). `<temp>` is `CLAUDE_CODE_TMPDIR`, else `TMPDIR`, else `/tmp`. Claude Code does not delete them, and on Linux `/tmp` is often memory. Shephrd does:

- **On close.** Every way Shephrd closes a Session, Project or Worker for good (the tab's ×, `close_session`, auto-close, discard, `close_worker`, `POST /orchestrators/:id/close`, archiving or graduating an idea) deletes the folders of the Claude Code sessions in it once their processes have ended. It runs in the background: the close never waits for it or fails over it. What is still in use after a minute is left to the sweep.
- **Sweep.** 2 minutes after start and then every 6 hours, the folders of sessions that ended outside Shephrd: only folders that match those two layouts exactly, under this user's own root, whose session isn't running, that no process is in or has a file open in, and untouched for 24 h. It also removes Shephrd's own staging folders (`shephrd-gh-…`, `shephrd-upload-…` and the like) a crash left in the temp dir, by the same rules.
- **Never** a running session's, Shephrd's or your own in another terminal (Claude Code's `~/.claude/sessions`, command lines, working folders and open files are read right before deleting), nor one a still open tab went on from in another harness. If that can't be read, nothing is deleted. Symlinks are never followed.
- **Pictures stay.** The session's transcript is read once more first, and any image it shows that isn't in `<dataDir>/media` yet is copied there; if a copy fails, the folder stays.
- **A reopened Session starts with an empty scratchpad.** Its conversation is all there, but files it had put in its scratchpad are gone. Anything worth keeping belongs in the repo or an artifact.
- **Not covered.** Codex, OpenCode, Devin and eve keep no temp folder that names its session (Devin's `devin-overflows-<uid>` doesn't say whose each one is), so theirs are left alone. So is the scratch of an agent started with a temp dir of its own that the server doesn't share. After `/clear` a pane's earlier session is left to the sweep.

Each run that deletes logs one line: `[scratch] removed 2 temp folders of closed Sessions, 148 MB freed`. `SHEPHRD_SCRATCH_CLEANUP=0` (server env) turns all of it off.

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/workspaces/:id/closed-sessions?limit=` | | `ClosedSession[]` |
| GET | `/api/workspaces/:id/agent-sessions?limit=` | | `{ total, sessions: AgentSessionRow[] }`: the Session history, every Session the Workspace agent started and every Project opened by hand (live, queued, done, closed, archived), uncapped unless `limit`; active (`queued` / `running` / `blocked` / `needs-you`) first, then ended (`done` / `closed`), each newest first. `queued`: waiting in the local-agent or load queue (`id` is the queue record's), or a tab that came up moments ago. `done`: its PR merged, or its plan, ops result or answer was delivered (a live tab: completed); any other ended Session is `closed`. Each row has its `harness`, a real `startedAt` (recorded at spawn, else its request's `createdAt`, else first seen) and `prs` chips (`{url, number, state, checks, title}`) joined to the server's cached PR reads (the Pull requests list, `prInfo`, the repo reads, PRs read as merged; `state: null` until one has seen the PR; no `gh` call per read). The same rows (first 100) ride on every `state` event as `Workspace.agentSessions`. `Workspace.lastActivityAt` (ms) rides there too: the newest agent turn, Workspace-agent message, Session start or end, closed Session or merged PR (`workspace-agent/last-activity.ts`); the Mac auto-archives a Workspace only 3 days after it, and never with queued or running work. |
| GET | `/api/closed-sessions/:id` | | One `ClosedSession`, however old (the list on `state` is capped). 404 for an unknown id or one reopened since. Not on the LAN. |
| GET | `/api/closed-sessions/:id/content?limit=&before=` | | `ChannelContent`, read-only: its agent's own transcript (it outlives the tab and the worktree), else, once that file is gone, the copy Shephrd kept, with `offline: true` (`transcripts/retained.ts`), paged as above. 404 for an unknown id, no agent session id, or a harness with no transcript (OpenCode, Codex and Devin are read by their session id only; for Codex and Devin it is the one their tracker found when herdr reported none). Also on the LAN. The apps open it when you tap a closed todo. |
| GET | `/api/session-records?ids=a,b` | | `{records: {<id>: SessionRecord}}`: the Session behind each tab id (`w1:t64`) or closed-session id (`cs_…`): `title`, `shortName` (2–4 words), `branch`, `requestId`, `closedId`, `closedAt`, `prs`, `openedAt`. The chat's Session rows name a Session that has left live state from it. A Session closed before records existed is answered from its closed-session row; unknown ids are left out (max 100 ids). `spawn_session` takes an optional `shortName` and returns it; `SessionInfo.shortName` carries it on live Sessions. |
| POST | `/api/closed-sessions/:id/reopen` | | `{ ok, ...ReopenResult }` = `{ ok, tabId, paneId, resumed, where, cwd, box?, branch, warning }`. `where`: `cloud` (a Session that ran in a box gets a new box on its branch, under the Instabox caps; `resumed` is false: the old box and its conversation went when it closed), `worktree` (a cloud Session when no box can be made — caps, Instabox off, no GitHub origin — or any Session recorded on a branch in the primary checkout: a git worktree on its branch, `warning` says why) or `folder` (a Project, or a repo with no commits). It never opens an agent for a branch in the Workspace root (`worktrees/primary-guard.ts`); with no way onto the branch it fails (400). Otherwise opens a new tab in the same folder, re-adding the worktree from its branch if needed, and runs `claude --resume <id>` / `opencode --session <id>` / `codex resume <id>` / `devin --resume <id>`. |

The Workspace agent's tools are `close_session` (no approval) and `reopen_session`. Its context lists "Recently closed".

### Tools that answer before they are done

The Workspace agent's turns are serial, so its Session tools don't hold one for work it doesn't need to see
(`workspace-agent/background-work.ts`). Accepted means started, not done; what went wrong (and a new Session's id) arrives as a `[report]`.

| Tool | Answers with | Still refused in the answer | Reported later |
|---|---|---|---|
| `spawn_session` | `{accepted, id, runner, note}`, or `{queued: true, …}` | bad arguments, no folder | the Session, or why nothing started |
| `send_to_session` | `{sent, accepted, requestId, ahead?, duplicate?}` | unknown Session, empty message, blocked on a prompt, being closed | only a message that failed or wasn't seen picked up, quoted |
| `close_session` | `{closed: true, closedId, teardown: "background", kept}` once every check passed and the record exists | `{closed: false, reason}`: working, unsaved or unpushed work, an upload in flight, undelivered messages | only a teardown that failed or a worktree that stayed |
| `reopen_session` | `{accepted, id, closedId, note}` | unknown, already reopened, its Workspace not open | the `ReopenResult`, or why not |

Messages to one Session are delivered in order, one at a time; when one fails, the ones behind it are not sent and are named in the
same report. A cloud box is looked at again right before it is deleted: refused then, it and its tab stay and the closed record is
taken back. A reopen waits for a teardown still running. What was accepted when the server stopped is in `background_work` and is
reported once on the next start: a message still waiting as never sent, one being delivered as one that may have arrived.
A delivery is given up on after 5 minutes; if it had begun typing, the next message still waits for it. A `[report]` itself is only in
memory until the Workspace agent reads it: a crash in between loses it, like any other report.
The routes, the app's close button and auto-close still wait for the whole thing.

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

The close is `close_session`'s path: it is recorded, stays in the Projects todo list as a done item (reopen it from there), and the worktree is removed when
clean. It also stops the agent (it doesn't refuse mid-turn) and closes its Workers' panes. Without `confirmed`, an
active tab is not closed: `closed: false` comes back with a fresh `preview`. Lossy work needs `discard`, which
force-removes the worktree; commits stay on the local branch. The pinned Workspace agent tab answers 400.

## The todo list: done and archived Projects and Sessions

The right column lists every Project and Session as a todo item (`server/src/store/list-items.ts`, table `list_items`, keyed
by tab id so it outlives the tab). `Orchestrator` and `ClosedSession` carry `completedAt`, `archivedAt` and `progress`
(`{ done, total }` of its plan todos, merged = done; with no todos, its live Workers). A closed one also carries its last
`plan`, and closing counts as done (`completedAt` = `closedAt` unless it was done earlier).

- **Done** (`completedAt`) is recorded once, the first time a live Project is not working or waiting on you and its plan says
  `done`, its final PR merged, or its Status check judged the run done. A turn ending is not done. Repeats keep the first
  time; it is cleared only if the Project starts working again or needs you again (which also un-archives it).
- **Plan items**: `report_plan` stamps `completedAt` on each todo the first time it is `merged`, on each wave the first time it
  is `merged`, and on the plan the first time it is `done`. Repeat reports keep the time; leaving done clears it.
- **Archive**: done items stay in the list, checked, until you archive them. Closing a tab (by hand or automatically once
  its work is delivered) never archives its item. Each Workspace in `/state` lists every closed one not archived (up to 100)
  and the newest 25 archived ones in `closedSessions`. Projects closed before the list existed start archived.

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/projects/:tabId/archive` | | `{ ok, completedAt, archivedAt }`. Works for a live tab or a closed one (by its `orchestratorId`); archiving twice keeps the first time. 404 if unknown. |
| POST | `/api/projects/:tabId/unarchive` | | `{ ok, completedAt, archivedAt: null }`. Restores it to the list; `completedAt` stays. |
| POST | `/api/workspaces/:id/archive-done` | | `{ ok, archived }`: archives every done item of the Workspace that isn't archived yet. |

### Session outcomes

Every Session declares what it ends in at `spawn_session {outcome}` (`SessionOutcome`: `pr` default, `plan`, `ops`,
`answer`). It is stamped on the pane (`shephrd_outcome`, read back as `SessionInfo.outcome`) and stored on the request
(`RequestRecord.outcome`). It picks the brief (`pr`: the feature/bug brief; the others: their own, saying no PR is
expected) and decides what done means (`server/src/workspace-agent/outcomes.ts`):

| Outcome | Delivered by | Done (auto-closed) when | Needs-you card (`AttentionItem.kind`) |
|---|---|---|---|
| `pr` | its PR | every PR merged into main, none open | `pr`: Merge |
| `plan` | `report_to_workspace` `delivered` + `artifactId` / `path` / `content` | the user approves | `plan`: Approve / Request changes |
| `ops` | `delivered` + `link` / `details`, or `command` for a step that is the user's | delivered with no `command` left, or the user says Done | `ops`: the command or the result link (copy), Done / Retry |
| `answer` | `delivered`, the answer in `summary` (+ `artifactId`) | delivered | `answer`: Got it |

- A merged PR never closes a plan/ops/answer Session or marks its request done; only its own delivery does. A
  supporting PR still open keeps it open.
- `RequestRecord.delivery` holds the latest delivery (a new one clears `decision`, so a revised plan asks again);
  `RequestRecord.status` is `review` while the user has a call to make, `done` once it's finished.
- The card is `outcome:<requestId>` with `delivery` and the decisions in `actions`, and stays until the user decides
  (`POST /attention/outcome`) or dismisses it, also after the Session closed.
- Card text: see "Card text" below. The card shows the delivery's `headline`, the key link or command and the
  decisions; `summary` and `details` sit under its collapsed Details.
- The health check judges a plan/ops/answer Session by its delivery: no PR is never "stuck" for it, and its nudge is
  "deliver it" rather than "commit, push and open a PR".

### Chat attachments

`POST /workspaces/:id/uploads` (`server/src/uploads/uploads.ts`) takes one image, or one text paste, as the raw request body. The iPhone
composer uses it, and so does a drop on the Mac composer. It is on the LAN allowlist as a write, so it is narrow:

- **Type:** the `Content-Type` must be `image/png`, `image/jpeg` (`image/jpg`), `image/heic` (`image/heif`) or
  `image/webp`, and the bytes must have that type's magic number; or `application/pdf` (`%PDF-` magic, stored as `<id>.pdf`; not accepted as an image `attachments` entry), or `text/plain`, whose bytes must be valid UTF-8 (a `charset` other than UTF-8 or ASCII is refused).
  Anything else → 415. `POST /ideas/uploads` takes the image types only.
- **Size:** at most 15 MB (413, checked on `Content-Length` before reading). An empty body → 400.
- **Rate:** 30 per minute per caller (a paired phone's device id, or the Mac) → 429 with `Retry-After: 60`.
- **Unknown Workspace** → 404, before the body is read.
- **Cleaning:** HEIC → JPEG and WebP → PNG (macOS `sips`). Then JPEG APP1 (Exif, XMP) and APP13 (IPTC) segments, and
  PNG `tEXt`/`zTXt`/`iTXt`/`tIME`/`eXIf` chunks, are removed, so no location reaches the disk. A JPEG's Exif
  orientation is written back as a one-tag Exif block.
- **Storage:** `<dataDir>/uploads/<workspaceId>/<16 hex>.<png|jpg>`, mode 0600. `url` is its `/api/media?path=` URL
  (the file is under the data dir, so `/api/media` serves it).
- **Text:** stored byte for byte as `<16 hex>.txt` in the same folder, mode 0600. Nothing in it is redacted: a secret you
  paste is in that file until you delete it. `/api/media` serves no `.txt`, so `url` is empty, and `width`/`height` are
  null. The agent reads it by `path`; `attachments` below names images only.

A message names uploads through `attachments` on `/workspaces/:id/agent/messages` or `/sessions/:id/messages`. Only
files in that Workspace's (the Session's Workspace's) uploads folder are accepted, so a phone can't point the agent at any other file. The phone shrinks each photo to
2000 px on its longest side (aspect kept; a PNG stays PNG, JPEG and HEIC become JPEG) and re-encodes it (no metadata) before uploading. The Mac composer puts a dropped image's
path straight into the text, for the Workspace agent and Sessions alike.

**Paste offloading (the Mac composer).** A ⌘V, ⇧⌘V or ⌥⇧⌘V of 1,500+ characters or 30+ lines never enters the text box,
because laying it out there hangs the app. The composer uploads it as `text/plain` and puts the stored path in the
message on its own line (`PasteOffload.swift`). A failed upload keeps the paste above the box with Retry and Discard, and
sending waits until each paste is uploaded or discarded. A paste belongs to the chat it was pasted in: it waits there
while you are in another chat. Smaller pastes go into the box as they are, and so does any paste to an agent in a cloud
box, which can't read a file on the server's machine. Idea chats don't offload.

### Media on cards

`AttentionItem.media` (`AttentionMedia[]`, at most 12) is built per card in `attention.ts` `mediaFor`, in this order:
1. what its Session reported (`RequestRecord.media`, then `delivery.media`);
2. the images inside its delivered artifact (`/api/artifacts/<id>/<file>`);
3. the images and videos in its PR's body, read in the same cached `gh pr view` as the PR's status (`media.ts`
   `prBodyMedia`). Only GitHub hosts count, so badges and tracking pixels are skipped. A repo path image is stored from
   the Session's worktree like a chat image (below) when it is there, so the card keeps it after the worktree is
   removed (a video there is served in place). So is an absolute link to a file on the PR's own head branch
   (`github.com/<repo>/blob/<head>/…?raw=true`, raw.githubusercontent). Repo files are read at the PR's merge commit once
   it merged, else its head commit (`headRefOid`), so a deleted branch doesn't matter.

   **Private repos.** A raw.githubusercontent URL or a `github.com/user-attachments/assets/…` image is a 404 to the apps
   without a token. So the server fetches each one itself with the user's GitHub login (`gh auth token`, in memory, never
   logged; sent only to github.com and raw.githubusercontent.com, never to the signed S3 URL an attachment redirects to),
   checks it is an image of at most 20 MB, and stores it in the media store (`server/src/media/github-media.ts`, index
   table `github_media`: URL → stored copy). A downloaded SVG (a vector attachment the apps can't draw) is rendered to
   PNG by `sips` and that copy is stored. A `github.com/<repo>/blob|raw/…` link in reported media is fetched as the raw
   file it names. The card then carries `/api/media?path=<stored>&from=<github url>`, like a chat image, and keeps it
   after the branch, worktree or PR is gone. The fetch runs each time the PR is read, and on each card's media (so a
   GitHub `url` a Session attached in its report's `media` is fetched too); the card rebuilds when an image lands. A
   network error, 5xx or 429 is tried again once at once, then after 2 min; a 404/401/403 or bytes that aren't an image
   after 30 min. Only an image that can't be fetched keeps its GitHub URL, and the apps (which also retry a failed load
   once) show "Image no longer available" for it. A markdown image of a user-attachment is an image; a bare attachment
   line is still a video (videos aren't fetched).

   **A link that isn't a file of the PR.** `gh pr view --json files` gives the PR's changed paths, and a repo path in the
   body that is not one of them but names exactly one image or video of the PR by file name (case-insensitive) is read
   from that file (`ownFile`, media.ts). PR #376's body had `![chip]($R/3-chip-closed.png)`, a shell variable a quoted
   heredoc never expanded, so its two images were 404s while the blob-URL ones loaded. An ambiguous or unknown name is
   left as written and the card shows its placeholder.

**Reported media is captured at report time.** `report_to_workspace` `media` paths are copied into the media store
(`<dataDir>/media/<sha256 prefix>.<ext>`, content-addressed, images and videos only, ≤ 50 MB from a box) when the report
arrives, never later, so the card references the stored copy and not the Session's path. From a cloud box the Mac pulls
each file over the box channel (`cloud/pull.ts`) in that same call, from the box user's home, `/tmp`, `$TMPDIR`,
`/data/workspace` and the checkout (a symlink out of those is refused). A file it can't pull (gone, outside those
folders, too big) is named in the result's `mediaSkipped` and still gets a tile on the card: `AttentionMedia.unavailable`
= "Image not kept: <why>", which the Mac and iPhone show instead of "Image no longer available". The tool description,
the shephrd-project skill and every `pr` Session's brief say so (`CAPTURED_AT_REPORT`, visual-proof.ts).

Same-origin URLs (`/api/media?path=`, `/api/artifacts/…`) are fetched from the server, with the token on the LAN.
`https://` URLs load directly.

**One pipeline with chat images.** Every card image (and video) that names a local file goes through the same store as
chat images (`persistCardMedia` / `cardPrMedia` in `server/src/media/chat-media.ts`) on each feed build: it is copied the
first time a card shows it and its `url` becomes `/api/media?path=<stored copy>&from=<original path>`, exactly like a
chat image — a worktree recording outlives the Session too.
The cards already open are stored on the first build after an upgrade. The Mac and iPhone draw card media with the
chat's own views (`CardMediaView`): the same thumbnails and sizing rule (capped for the card), the same "Image no
longer available · <file name>" line, inline muted video, and the chat's full-size viewer (zoom; Esc or a click outside
the image closes it on the Mac, swipe down on the iPhone). The first four show; "+N more" opens the viewer on the next.

### Chat images that outlive their Sessions

Agents show screenshots in chat as markdown images of local paths (`![Before](/tmp/claude-502/…/scratchpad/before.png)`).
Those files go away: a Session's scratchpad and worktree are deleted when it closes, and macOS cleans `/tmp`. So the
server keeps a copy (`server/src/media/chat-media.ts`):

- **Persist on sight.** Every transcript tracker (Claude Code, OpenCode, Codex, Devin) passes each message through
  `withChatMedia`. A markdown image of a local image file (outside code) is copied into the content-addressed store,
  `<dataDir>/media/<sha256 prefix>.<ext>`, the first time it is seen, and the message's `text` then names
  `/api/media?path=<stored copy>&from=<original path>`. `from` keeps the path the agent wrote (the apps caption with it);
  the agent's transcript file is never rewritten. An index (`chat_media` in `shephrd.db`: path, size, mtime → copy)
  remembers each copy, so once the original is gone the newest copy of that path is used.
- **Before a scratch folder is deleted** ("Scratch folders"), the Session's transcript is read once more, for messages written
  while the server was down or in a conversation it never followed.
- **Backfill.** Once per data dir (marker `<dataDir>/media/.chat-backfill-v1`), 15 s after start, the server stores the
  images still on disk that Claude Code and Codex transcripts from the last 30 days name.
- **Limits.** Only png/jpg/jpeg/gif/webp/heic files whose first bytes are that image type, at most 20 MB, whose real path
  (symlinks resolved) is under the home folder, `/tmp`, `/private/tmp` or the per-user temp dir (`os.tmpdir()`, where an
  unsaved CleanShot capture can land). Files already in `<dataDir>/media` or
  `<dataDir>/uploads` are left as they are. `/api/media` itself is unchanged: on the LAN it serves only what it already
  served, now including the stored copies (they are under the data dir).
- **Truly gone.** A path that was never stored and no longer exists stays as written; the Mac and iPhone draw one small
  "Image no longer available · <file name>" line instead of a thumbnail-sized box.

### Card text: short Needs-you cards

Every Needs-you card is short: its title, at most two plain sentences (`AttentionItem.headline`), the key link (a
delivery's `link` / `command` / artifact, or the PR), and its buttons. The rest (the long `summary`, a delivery's
`details`, a decision's `context`, a file `path`) is under a collapsed **Details** on the Mac and iPhone, and one
`AttentionItem.check` line ("⚠ Check: …") sits above the buttons when the agent says something isn't verified or the
user must check or do it. `server/src/workspace-agent/card-text.ts` fills both on every rebuild:

| `headline` from | When |
|---|---|
| the agent's own `headline` (`report_to_workspace`, `ask_decision`; ≤ 140 chars, trimmed to one line) | it sent one |
| the card's situation (blocked / PR / done cards: already short, written by Haiku) | that kind |
| one Haiku turn (`askHaiku`, JSON `{headline, check}`), cached per card id + text in `attention_card_text` | any other card whose text is longer than 140 chars; the rebuild after it lands shows it |
| the summary's first sentence, ≤ 140 chars | until then, or when the model fails (not retried for the same text) |

`check` is Haiku's when it wrote one, else the first sentence of the card's text that says "not verified", "please
check", "you need to"… (`findCheck`). On a blocked / PR / done card it is never taken from the situation that is
already its headline (a PR situation's "Check the media, then merge." is Shephrd's advice, not something the agent didn't
verify). Prompt and secret cards keep their own body and get neither. Push notifications
(`AttentionNotification.body`) use the headline too. The agents' rule (Session brief `DECISION_LINE`, the plugin's
skills, the Workspace agent's prompt): "card headline: one or two short sentences a busy person can act on; no IDs,
hashes or tool names unless needed to decide".

### Chat cards: questions answered and decisions asked in an agent's chat

So answers don't scroll away in a long chat, the Workspace agent tracks them as requests with no Session
(`RequestRecord.chat`, a `ChatCard`; `server/src/workspace-agent/chat-cards.ts` and `chat-ask.ts`). The headless agent
has the tools `answer_question` and `ask_decision`. A herdr-tab Workspace agent calls them through the plugin
(`/mcp/answer`, `/mcp/decision`).

| Tool | Request | Needs-you card |
|---|---|---|
| `answer_question {question, answer, refs?}` | outcome `answer`, status `done`, `delivery.summary` = the answer | `answer` (`outcome:<requestId>`): the question as title, the answer, ref chips, Show in chat; Got it = `POST /attention/outcome` `acknowledge` |
| `ask_decision {question, headline?, context?, choices?, refs?}` | status `review`, `chat.choices` (keys `c1`…) | `approval` (`ask:<requestId>`): the context, ref chips, one button per choice (`options`), Show in chat |
| A Session's `report_to_workspace {…, question?, choices}` | the same decision, anchored on the Session's pane | the same `approval` card, owned by the Session ("<Session> asks you to decide") |

- **Refs** (`ChatRef`): the ones passed, then PR URLs, `#24` (in the Workspace's repo), `art-…` ids and Session names
  found in the text. Deduped, max 8.
- **One card per answer**: answers are never folded together, even when written seconds apart: each is its own
  `outcome:<requestId>` card with its own Got it and its own place in the pager. `AttentionItem.group` (and the
  `answers:<id>` card id) is no longer produced. A chat answer's Got it is not reported back to the agent.
- **Show in chat**: `ChatAnchor {paneId, at, messageId, orchestratorId}` (`orchestratorId`: the Session or tab it was
  asked in, so the card follows that Session when it is reopened). The feed fills `messageId` with the transcript message holding
  the tool call once it appears, and the app scrolls there, or to the message closest to `at` until then.
- **Quick replies**: a choice button sends `Re: <question> (approval ask:<id>) — <reply or label>` as an ordinary chat
  message (`POST /workspaces/:id/agent/messages`, or `/agents/:paneId/prompt` for a herdr-tab agent). The server records
  `chat.chosen` and marks the request `done`. An untagged message that is exactly one choice ("merge") does the same.
  `update_request` to `done`/`cancelled` or Dismiss also clears the card. The phone needs no new route: it sends the
  same message through the allowlisted `/api/workspaces/:id/agent/messages`.
- **Choices** (`ChatChoice`): `label`, `reply?`, `description?`, `recommended?`. The first choice marked `recommended` is
  moved first (keys follow the final order); its `description` is the one-line reason.
- **Buttons in the chat** (`ChatMessage.decision`, a `MessageDecision {requestId, card, question, choices, chosen,
  open}`): the server attaches each decision with choices to the message that asked it (the message holding the
  `ask_decision` / `report_to_workspace` call nearest the anchor's time; `chat-decisions.ts`), on every transcript read
  (`GET /agents/:paneId/content`, `GET /workspaces/:id/agent`) and on the `messages` stream. When the request changes
  (asked, picked, closed) the message is sent again as a `messages` event, so the buttons appear and collapse (`open:
  false`, `chosen` = the key, `reply` for own words, null when closed) without a reload. A button sends the same Reply
  text as the card's, to the chat it is in. An untagged typed choice only answers a decision asked in the chat it was
  sent to (a "merge" to the Workspace agent never answers a Session's question); a tagged reply answers its card
  anywhere. The phone shows the buttons in the Workspace agent's chat (the only chat it has); a Session's decision on
  the phone's Needs-you card still opens its project.
- Chat requests are read with their own query (`listChatRequests`), so a run of answers never pushes a Session's
  request out of the feed's window.

#### One card per piece of work

`server/src/workspace-agent/card-dedupe.ts` (pure rules) and `chat-ask.ts` (I/O). Before a card is raised through
`ask_decision`, `report_to_workspace` with `choices`, or `report_to_workspace` `delivered`, the server compares it with
the Workspace's open cards (the ledger's pending decisions, plus every other card on the live list) and with the
decisions answered in the last two hours. This happens on the server, so it never depends on an agent remembering.

- **Related** means: the same request id; the same Session or branch; overlapping PRs (`owner/repo#n` from refs and the
  card's PR); or, as a last resort, word overlap on the question (Jaccard over words without PR numbers or stop words,
  ≥ 0.5). Two cards naming disjoint PRs are never related by their words ("Merge #24?" vs "Merge #40?").
- **Same question, same work → updated in place.** The question is the same, or the PR sets are equal with some word
  overlap, or the request/Session is the same with ≥ 0.5 overlap, or there are no PRs on either side with ≥ 0.8. The
  open decision gets the new question, headline, context, choices and refs, and keeps its id and request. This happens
  only when it was asked in the same chat, since the pick must reach the agent that asked.
- **Covered → superseded.** The new card's PRs are a strict superset of the old card's (#152–#154 vs #152), or it is the
  same work asked from another chat (a Session's "Ready to merge #155?" and the Workspace agent's "Merge #155?"). The
  old card is dismissed and kept in the Cleared history (`reason: 'superseded'`, `supersededBy`, "Superseded by “…” ·
  auto-dismissed"). A superseded decision's request is `cancelled`, with `chat.supersededBy`.
- **Unrelated → created.** A related card that is neither the same question nor covered is left open and listed under
  `related`.
- **Explicit:** `updates: "ask:…"` updates that decision. If it was asked in another chat, or is not a decision, it is
  superseded instead (with a note). `supersedes: [ids]` dismisses those cards. The two are the agent's own choice after
  `list_open_cards`.
- **Never replaced:** a live prompt (`blocked`), a secret request, a tool approval, an answer card, a PR card. Any of
  these is only listed under `related`. A delivered plan/ops card goes only when named in `supersedes`. A decision
  carrying a PR stands for that PR, so the feed drops the separate `pr:` card for it on every rebuild.
- **Answers still route.** A decision the user already picked on is never updated or superseded: it shows under
  `answered` ("act on that pick"), and an explicit `updates` on it makes a new card instead (with a note). A pick that
  arrives later for a superseded card (a stale screen, a button under an old chat message) is recorded on it
  (`chat.chosen`), and the tagged message reaches its agent as usual. The pick never answers the newer card.
- **Tool result** (`CardDedupeResult`): `outcome` `created` / `updated`, `card`, `superseded [{card, title, why}]`,
  `related [{card, title, why[]}]`, `answered [{card, question, chosen}]`, `notes`, and `result`, one line:
  "updated card ask:req_1", "created card ask:req_3; superseded ask:req_1, ask:req_2".

### Ship it or drop it (Workspace agent mode)

Work is never parked. `close_session` refuses when a worktree has uncommitted or unpushed work. The Workspace agent then either gets the work committed, pushed and PR'd, or closes the session with `discard: true` (force-removes the worktree; committed work stays on its local branch). `merge_pr` squash-merges on the remote, and only when the PR is open, not a draft, mergeable, and its checks are green or absent. Everything the Workspace agent sees and merges is scoped to its Workspace's repo (`workspace-agent/scope.ts`): PRs from other repos never reach the health check, "Needs you", the context block or reports, and `merge_pr` refuses them (a Workspace with no GitHub remote owns no PR). The Session health check (a built-in reminder, every 2 h by default; `health.ts`) replaced the old 5-minute `[sweep]`. It classifies every active Project as moving, stuck (a draft PR, failing checks, conflicts, a green PR ready to merge, unsaved work with no PR, looping on a failing test, idle, a crashed pane), waiting on the user (with the exact question) or done, and sends the Workspace agent one `[reminder] Session health check: …` with only what changed. An unchanged blocker is re-surfaced at most once a day.

## Load guard (this Mac's load, and agents throttled to it)

The server samples this Mac every 15 s (`server/src/system/`) and keeps agents from overloading it. Sampling is
cheap: `os.loadavg()`, `fs.statfs`, one `sysctl` for memory pressure, one `ps` (plus `ps -E` on the few heavy
processes, to read the `HERDR_PANE_ID` each inherited from its agent's pane), and `pmset -g therm` at most once a
minute. The Mac app relays `ProcessInfo.thermalState`, which wins while it is fresh (10 min).

- `GET /system/load` → `SystemLoad` (packages/shared/src/system.ts): `level` (`ok` | `busy` | `overloaded`),
  `reasons`, `cpu` (`load1`, `load5`, `cores`, `perCore`), `memory`, `thermal` (`state`, `source` app|pmset,
  `speedLimit`), `disk` (free/total bytes of the data dir's volume), `panes` (heavy processes per agent pane: `cpu` %,
  `rssBytes`, `processes` name → count, heaviest first), `simulators` (`booted`, `lockHeld` = `/tmp/shephrd-sim.lock`
  exists, `lockOwner`), `paused` (panes asked to pause), `manualPause`, `queue` (`QueuedSpawn[]`), `warnings`,
  `orphans` (`OrphanProcess[]`, below), `thresholds`. Also on the phone's LAN allowlist (read-only).
- SSE `load` `{load: SystemLoad}`: sent when the level, pauses, queue, warnings or the rounded numbers change.
- `POST /system/load/pause-all` → `LoadActionResult {sent, load}`: every agent gets "[shephrd] The user paused all
  agents: pause heavy work …", and spawns queue until Resume all. Mac only (loopback), never the phone.
- `POST /system/load/resume-all` → `LoadActionResult`: every paused or redirected agent gets the resume message and
  queued spawns start. While still overloaded, automatic pausing is off until the level next drops.
- `POST /system/orphans/stop {pgid}` → `OrphanStopResult {ok, pgid, signalled: group|process|null, error, load}` (409
  when refused): the orphan card's Stop. SIGTERM to that process group, only when it is still a listed orphan and its
  top pid still has the start time the card showed (a reused pid is refused); only the top pid when the group is the
  server's own. The user's click is the only trigger. Mac only (loopback), not on the phone's allowlist.
- `POST /system/thermal {state}`: `nominal` | `fair` | `serious` | `critical` (the Mac app, on connect and on change).
- `GET /attention/system` → the open `system` cards. `POST /attention/dismiss {id}` with a `system:` id dismisses one
  until its condition changes.

**Local agent limit** (`server/src/system/slots.ts`; the hard count that blocks starts, the load guard above stays the
softer signal and still pauses builds):
- Default `min(cores − 1, memory ÷ 1.2 GB)`, at least 1 (3 on 4 cores / 7.7 GB); Settings → "Local agents at once" sets it
  (`<dataDir>/local-agents.json`). It counts every local herdr agent across all Workspaces: Sessions, Projects, Workers,
  idea agents, fleet tabs, and agents or tabs Shephrd did not start. Not Workspace agents (in-process), not cloud/Instabox
  mirror panes.
- **`spawn_session` returns at once**, for a box and for a local Session, with `{accepted: true, id: "spawn_…", runner, note}`;
  the start runs in the background (`workspace-agent/background-spawn.ts`) so the Workspace agent's turn is not held. How it
  ended arrives as a `[report]`: the `Spawned` Session (id, branch, request), or why nothing started (cloud caps, no origin, …;
  the ledger request is cancelled as before). A second call for the same title while it is being made returns the same `id` with
  `duplicate: true`. Because the cloud cap check runs in the background, a refusal past the caps in the over-the-limit case
  is a failure `[report]` rather than a local queue entry. A local launch that is queued is still answered as `queued` (next item).
- `spawn_session` (local runner), `start_project` and `spawn_worker` (local) over the limit return
  `SlotQueuedResult {queued: true, id, position, reason, limit, used}` instead of starting; FIFO, persisted in
  `<dataDir>/local-queue.json` and restored on restart; a queued launch starts by itself when a slot frees (a [report] to the
  Workspace agent, or a note in the Project's pane). With Instabox on and no explicit `runner: 'local'`, a Session or a Claude
  Project goes to a cloud box instead of queueing (if the cloud caps refuse, it queues). An explicit `runner: 'local'`
  stays local and queued. A start the limit admits still passes the load guard.
- `GET /system/slots` → `LocalSlots {limit, defaultLimit, custom, used, agents[], queue[]}` (also `SystemLoad.slots`, SSE
  `load`). `PUT /system/slots/limit {limit: 1…64 | null}` (Mac only). `POST /system/slots/cancel {id}` and
  `/system/slots/move-to-cloud {id, override?}` → `SlotActionResult {ok, error, accepted?, id?, slots}` (409 when refused; both also on
  the phone's allowlist). **A launch pinned to this machine on purpose (`explicitLocal`: `runner: 'local'` with a reason, a Workspace pin, a fallback) is never moved**: the queue row carries `localOnly {code, reason}` and `canMoveToCloud: false`, and `move-to-cloud` answers 409 unless the apps send `override: true` after the user confirms (`canOverrideToCloud`); agents have no override. **Slots count working agents** (`server/src/system/slot-count.ts`): `working`/`unknown` always count, `blocked` for 30 min, `idle`/`done` for a 5 min grace, Ideas panes only while working (+5 min); each `SlotAgent` has `status`, `counted`, `released` ("released (blocked > 30 min)"), `ideas`. Counting only: no pane is closed. **`move-to-cloud` returns at once** with `{ok: true, accepted: true, id}`: the launch is claimed
  synchronously (`SlotQueueItem.moving: true`; a second call for it, `cancel` and the queue's own start all refuse or skip
  it, so one launch makes one Session), and the box is made in the background. The outcome reaches the Workspace agent as
  a `[report]` ("… moved to the cloud: {Session}" or "… could not move to the cloud: {why}. It is still queued locally."); a
  failure puts the launch back in the queue. A server restart mid-move leaves it queued (the claim is in memory).
- The Workspace agent's context has a `## Local agents: N of M slots used` block listing the queue.
- Fleets must launch through `spawn_worker` / `start_project` (the queue), never raw `herdr tab create`: raw tabs bypass the
  queue, although their agents still count against the limit.

**Levels** (policy.ts, hysteresis)**Levels** (policy.ts, hysteresis): `busy` at ≥ 0.75 load per core (leaves under 0.55), memory pressure warn or thermal
fair; `overloaded` at ≥ 1.25 per core (leaves under 0.9), memory critical, thermal serious/critical, or free disk under
3 GB. Going up takes 2 samples in a row; going down takes 3 in a row under the exit line, then drops to what the exit
test says. Override any threshold in `<dataDir>/load-guard.json` (`LoadThresholds` keys; `"enabled": false`, or
`SHEPHRD_LOAD_GUARD=0`, watches and reports without messaging or queueing). The file is re-read when it changes.

**After a wake from sleep** (load-guard.ts): the 1-minute load average jumps to several times the core count right
after a wake (the sleeping threads all run at once) and decays slowly, which used to read as "overloaded" on an idle
Mac. Each sample compares the wall clock with the monotonic clock (`performance.now`, which stops while the Mac
sleeps — on macOS libuv's `uv_hrtime`, behind `performance.now`, reads `mach_absolute_time`, which does not tick while the CPU sleeps, whereas `Date.now` follows the real-time clock); more than `WAKE_GAP_MS` (30 s) more wall time than monotonic time is a wake. For `WAKE_WINDOW_MS` (4 min:
four 60 s decay constants, plus the 3 calm samples the way down needs) load1 may not push the level up by itself: it
is capped at the cores the heavy panes really use (their summed CPU / 100). So memory pressure critical, thermal
serious/critical, free disk under the threshold and sustained heavy pane CPU (2 samples) still overload during the
window; after it the normal rules apply and a Mac that is really busy goes overloaded. Thermal is reported exactly as
before, including after a "Dark Wake Thermal Emergency". The reported `cpu.load1` is always the real reading. Not
done: leaving overloaded on CPU utilisation instead of load1 (the window covers the wake case; utilisation would need
another sampler).

**When overloaded:**
- *Admission*: `spawn_session` (local runner) and the herdr Workspace agent's `start_project` (`POST /mcp/projects`)
  return `QueuedSpawnResult {queued: true, id, position, reason}` instead of starting. One queued launch starts per
  sample once the level drops; the Workspace agent gets a `[report]` (or its pane a `[shephrd]` note) when it does. The
  app's own "Start project" is your explicit action and is never queued. Cloud Sessions don't load this Mac and pass.
- *Pause*: the heaviest agent panes (heavy CPU ≥ `pauseMinCpu` 40 %, at most `maxPaused` 4) get "[shephrd] The Mac is
  overloaded: pause heavy work (builds, tests, simulators) until I say resume. …". A pane that turns heavy later in
  the same episode is paused too. Nothing is ever killed.
- *Redirect*: every other working agent gets, once per episode, "[shephrd] The Mac is overloaded (…): switch to
  lighter work until I say resume. Run one test target instead of the whole suite, no parallel builds (one build at a
  time), no second simulator, and don't launch new Workers."
- *Resume*: on leaving overloaded, each paused and redirected pane gets "[shephrd] Load is back to normal: resume.
  Keep builds and test runs one at a time."
- Workers are launched by Project agents through herdr directly, so the server cannot queue them; the pause and
  redirect messages tell those agents not to launch new Workers.

**System cards** (`AttentionItem.kind` `system`, scope `"system"`, report-only, actions `dismiss`):
- `system:disk` under 10 GB free (`diskCardBytes`): the free space and the biggest regenerable folders (Xcode
  DerivedData, CoreSimulator devices and caches, SwiftPM's cache, build folders of Session worktrees no live pane is
  in), sized with `nice du -sk` at most hourly while the card is up. Shephrd never deletes anything.
- `system:simulators`: more than `maxSimulators` (1) booted (`launchd_sim` processes), or one running with no
  `/tmp/shephrd-sim.lock` holder. Report only; no simulator is shut down.
- `system:orphan:<pgid>` (actions `stop`, `dismiss`; `orphan: OrphanProcess`): heavy work no live agent can be asked to
  pause. The sampler's `ps` also reads each process's ppid, process group and age; heavy processes (builds, test runs,
  not simulators or merely busy interpreters, never the server's own group) are grouped by process group, and a group
  is orphaned when it has run at least `orphanMinAgeSec` (30 min) at `orphanMinCpu` (25 %) or more and either a
  `HERDR_PANE_ID` it carries names no live pane (`pane-gone`), or it carries none and its top process's parent is
  launchd (`launchd`). Its title is "Orphaned heavy work: node --test · running 22 h", its summary the command, age and
  cwd (`lsof`). Stop sends SIGTERM (above); nothing stops it automatically. Simulators stay on `system:simulators`:
  CoreSimulator launches them, so they never carry a pane.

**Workspace agent:** every turn's `<shephrd-context>` starts with `## Mac load: <level> (<reasons>) · load L on N
cores · disk X GB free`, followed by what to do (hold off spawning, how many are paused or queued, the warnings,
including each orphan: `orphaned heavy work (…): <command> · running 22 h · <cwd> · 480 % CPU`).

## Machines

Every machine this server knows about, in one list (`server/src/machines/`, types in
`packages/shared/src/machines.ts`, Swift `mac/…/Models/Machines.swift`). Read on request; nothing is pushed over SSE.

- `GET /machines` → `MachineList {serverId, serverName, generatedAt, machines, spend?, notes}`. Each `Machine` has
  `id`, `kind` (`server` | `device` | `box` | `nomac`; `ssh` is reserved and never produced), `name`, `status`
  (`ok` | `busy` | `overloaded` | `paused` | `needs-repair` | `unreachable`), a one-line `detail`, `sessions` (the
  Orchestrator ids of the Sessions running there), `actions` (only ones with a route: `revoke` on a device, which is
  `POST /lan/devices/:id/revoke`; on a box `stop` + `delete` while it runs, `resume` + `delete` while it is paused or
  stopped; `stop` on the NoMac row while a Mac this server started runs), an optional `cost` (`{spentUsd?, perHourUsd?, capUsd?, estimated: true}`), and the
  one block matching its kind:
  - `server` (always first): `{herdrConnected, load {level, perCore, cores, manualPause}, disk {freeBytes, totalBytes}, memory}`
    from the load guard. `unreachable` while herdr isn't connected; `paused` while Pause all is on; else the load level.
  - `device`: a paired phone or full-scope Mac, `{scope, lastSeenAt, expiresAt, lapsed}` (`lapsed`: the server's verdict by its own clock, so a client with a skewed clock still files the device correctly; absent from an older server, which clients read as `expiresAt` passed). Revoked devices are left out; one
    that lapsed (unused for 90 days, `expiresAt` passed) is `needs-repair` with the detail "lapsed … unused: pair it again" and still has the `revoke` action (the Mac files it under "Lapsed" and calls it Remove); an active device's detail has no expiry ("phone · seen 2 min ago"), and so is a phone marked `needsRepairAt` (detail "address changed: re-pair"; it clears when that phone gets through again).
  - `box`: one of Shephrd's Instabox boxes (`instabox ls --meta shephrd=1`), `{state, ownerSessionId, orphan, worker, workspaceName?}`.
    `orphan` is true when no live Session tab or cloud Worker pane uses it (the reaper deletes it once it pauses);
    `workspaceName` (from the box's `shephrd_workspace` label) still says where an orphan came from.
  - `owner` (on a box, and on a NoMac Mac row whose starter was recorded): who uses it, in words, `{sessionId, workspaceName,
    sessionTitle, branch, role: 'session' | 'worker', sessionTodayUsd?}`. A Worker's box names its parent Session
    (`role: 'worker'`; `sessionId` is the parent's, so tapping it opens that Session). `sessionTitle` is the plan title, else the tab name.
    `sessionTodayUsd` sums that Session's boxes (its own and its Workers') for the UTC day, estimated. Absent on an orphan
    (the Mac shows "No Session — safe to delete?") and on a Mac nobody recorded.
  - `nomac:<session id>` rows (one per running Mac or job, from NoMac's `GET /api/v1/mac/sessions` with the server's key; the
    plain `nomac` row stays the account row with credit, cap and Stop): `nomac.mac {id, state, job, startedAt?, costUsd?,
    idleStopsAt?, stopsAt?, attribution: 'recorded' | 'unknown'}`. **Attribution is recorded, never guessed**: a box's
    `nomac` shim (installed by prework in front of the real CLI) appends a `nomac_started {mac}` call to the outbox after a
    successful `nomac start` / `attach`; the bridge runs it with the pane that box is tracked as and the server keeps
    `<dataDir>/cloud/nomac-starters.json` (newest 50). The Mac's `owner` is that pane's Session (or its Worker's parent). A Mac
    started by hand, from another machine, or before the shim, or whose Session is gone, is `unknown` and has no `owner`.
    Key refresh: `mac/scripts/nomac-grant.sh` (run by `nomac-check.sh` when a box has no key) appends the cloud call `nomac_key {}`; the reply is `{granted: true, path: '~/.config/shephrd/env'}` (the key was written into the box's env file, `nomac-status` is `ok`) or `{granted: false, reason, resetsAt?}` (`resetsAt` is the next 00:00 UTC when the daily cap refused; the reason says when it resets; also refused: low credit, no key on the server, a Session whose title and request aren't Swift/Xcode work by `appleWork`, a box with no recorded task). The reply never holds the key; a box's asks within 60 s get the last answer. Code: `cloud/nomac-grant.ts`; the task text is recorded at spawn in `<dataDir>/cloud/box-tasks.json`.
    Over the daily cap the refusal also carries `capDecision: true`; the box then runs `mac/scripts/nomac-grant.sh --cap`, the cloud call `nomac_cap_decision {}` → `{ok: true, raised, card, suggestedUsd}` (one "raise NoMac to $X for today?" decision card, deduped; a Raise writes the UTC-day override and re-grants every waiting box) or `{ok: false, reason}`. `request_secret` for `NOMAC_API_KEY` is refused with 400 while the server holds a key. A saved `*_API_KEY` / `*_TOKEN` from a box also returns `serverSaved: true, note` (kept on the server for later boxes). `PUT /api/machines/nomac/cap` raising the cap re-grants the waiting boxes. See `docs/nomac.md`.
    Leases: `mac/scripts/nomac-run.sh` appends `nomac_lease {mac, action: 'acquire'|'release', key}` when a Session takes or
    releases its lease on the shared Mac (the lease book itself lives on the Mac, `docs/nomac.md`); the server keeps
    `<dataDir>/cloud/nomac-leases.json` and the row's `detail` ends " · leased by <Session title>, …" (leases taken in the last hour).
    A failing NoMac list is a `notes` line ("NoMac Macs: …"), not an error.
  - `nomac`: `{running, creditUsd?, capUsd?, spentTodayUsd?, elsewhere?}` from `nomac status --json` and the credit line
    of `nomac whoami` (nothing else it prints is read). `capUsd` is NoMac's daily cap (`SHEPHRD_NOMAC_DAILY_USD`, or
    `PUT /machines/nomac/cap`; default $2) and `spentTodayUsd` the credit used since the UTC day's first reading
    (estimated). `elsewhere`: the running Mac was started from another folder, so no `stop` is offered. Absent when the `nomac` CLI isn't installed; `needs-repair` when it isn't signed in.
- A box's `cost` is `{spentUsd, perHourUsd?, estimated: true}`: a running box's hours since 00:00 UTC (or its creation)
  × `SHEPHRD_CLOUD_BOX_HOURLY_USD` (default $0.05, not a published rate); a paused or stopped box is 0; a box whose
  creation time the provider didn't give has no `cost`.
- `spend`: `{instaboxAccountTodayUsd?, shephrdBoxesTodayUsd?, capUsd?}`, estimated, for the UTC day. The account total is
  `instabox usage` (the whole account, as the cap is: decision D5, the cap stays on it); `shephrdBoxesTodayUsd` is the
  sum of the box estimates (absent when any box couldn't be estimated). Absent when Instabox is off and its CLI isn't
  installed. At 80% of the daily cap a `system:cloud-spend` card is raised on Needs you (`system` scope, dismissable),
  once per UTC day: a dismissal lasts until the next day.
- Every source fails soft (10 s each): one that throws or times out leaves its machines out and adds a line to `notes`
  (`"Instabox: not signed in"`), and the route still answers 200.

`GET /machines` is also on the phone's LAN allowlist (read-only). The control routes below are **full scope only: none
is on `LAN_ALLOWLIST`, so a paired phone gets 404 on every one**.

- `POST /machines/boxes/:id/stop` `{force?}`, `POST /machines/boxes/:id/resume`, `DELETE /machines/boxes/:id` `{force?}`
  (`:id` is the provider's box id, without the list's `box:` prefix). Only boxes Shephrd made (the `shephrd=1` label)
  can be acted on; any other id, and any box labelled `shephrd_instance` with another instance's id, is `404 {reason: 'not-shephrd'}` and never reaches the provider (a box with no instance label can still be deleted by hand). Stop (of a running box)
  and delete run the same unpushed-work check as closing a Session and refuse with
  `409 {error, reason: 'unpushed' | 'unreadable', lost?: ["2 uncommitted files", "1 unpushed commit"]}` while the box
  has uncommitted or unpushed work, can't be read, or its repo can't be worked out. The Mac asks the user, then sends
  `force: true`. A paused or stopped box isn't woken to be read for a stop. A provider failure is `502 {reason: 'failed'}`.
  → `200 {ok: true}`.
- `POST /machines/nomac/stop` → `200 {ok: true, wasRunning}`: `nomac stop` for the Mac this server started
  (`409 {error}` for one another folder started, a missing or failing CLI).
- `PUT /machines/nomac/cap` `{dailyUsd: number | null}` → `{dailyUsd, overCap?}`: NoMac's daily cap (≤ $500; null returns
  to `SHEPHRD_NOMAC_DAILY_USD` / $3). At or over it a new box no longer gets the NoMac key (`CloudBoxes.start`); running
  boxes and local Workers keep theirs. The NoMac key itself is stored by Settings → NoMac (`nomac login`) and reaches
  boxes as an Instabox Secret, never an env var Shephrd writes.

### Machine caps (placement phase 0)

Each `Machine` (not `ssh`) also carries `caps`, `capacity` and `health`, derived by `server/src/machines/caps.ts` `capsOf`:
`caps {os, arch, tags, agentHost, xcode, simulator, clis{gh,railway,vercel: 'logged-in'|'absent'}, nomacAccess, gpu,
diskFreeGb, trust: 'own'|'provider'|'ephemeral'}`, `capacity {slots, used, load, usdPerHour, dailyBudgetLeftUsd}`,
`health {reachable, lastSeen, protocol}`. The server is own hardware with its local-agent slots and load level (CLI logins
read `absent` until host_cli logins are fed in); a box is Linux, ephemeral, Claude only, priced from the cloud spend
module; NoMac is macOS with Xcode and Simulator, `nomacAccess`, and `agentHost: false` (a build target, never a Session
host); a full-scope LAN Mac is own hardware (Xcode/Simulator only from what it reports). Nothing places on these yet.

`spawn_session` (the Workspace agent's MCP tool) takes `needs?: Need[]` (`xcode`, `simulator`, `gh`, `railway`, `vercel`,
`nomac`, `gpu`, `heavy`, `local-files`, `os:linux`). An unknown value is an error. It is appended to the Session's runner
reason (`[needs: …; recorded, not used to place yet]`) and does not change `chooseRunner`.

## Runner order

<!-- runner-order:start (generated by scripts/runner-docs.ts from packages/shared/src/runner-policy.ts; do not edit) -->
Where it runs, in this order: Instabox first for every Session and fleet agent; local second, only when Instabox is down or at capacity, or the work cannot be done from a cloud box; NoMac only for Swift/Xcode builds, tests and simulator runs. `runner: 'local'` needs a `localReason`: `local-only-secret` (the work needs a secret that exists only on this machine); `instabox-unavailable` (Instabox is down, not signed in, or turned off in Settings); `instabox-at-capacity` (Instabox is at capacity (the cloud caps refuse a box)); `user-asked` (the user asked for this machine). Without one, the Session is moved to Instabox and `runnerNote` says so. "Needs local files" is not a reason: put that evidence in the brief. A box that cannot run the work (a non-Claude harness, no GitHub origin, no commits) or is full falls back to this machine on its own, with the reason recorded.

| `localReason` | Allowed when |
|---|---|
| `local-only-secret` | the work needs a secret that exists only on this machine |
| `instabox-unavailable` | Instabox is down, not signed in, or turned off in Settings |
| `instabox-at-capacity` | Instabox is at capacity (the cloud caps refuse a box) |
| `user-asked` | the user asked for this machine |

Codes stored on a Session (`SessionInfo.runnerCode`, `ExecutionInfo.code`, the `shephrd_runner_code` stamp): `local-only-secret`, `instabox-unavailable`, `instabox-at-capacity`, `user-asked`, `default`, `pinned`, `box-blocked`, `rerouted`.
<!-- runner-order:end -->

`spawn_session` takes `localReason` beside `runner`; `spawn_worker` (`POST /mcp/workers`) takes the same field (400 for a value outside the list). A rerouted request is answered with `runnerNote` (Session) or `note` (Worker). `needsMac: true` is refused with 422 (`POST /mcp/workers`, `POST /mcp/projects`) or a tool error (`spawn_session`) unless `appleWork` also says the title and brief are a Swift/Xcode build, test or simulator run; `false` and unset are never refused. When the cloud caps refuse a box (429), a Session or Worker falls back to this machine through the local-slot queue with reason "Instabox at capacity" and code `instabox-at-capacity`; a Session reports the fallback in its `[report]` (the tool answered at once), a Worker in `note`. Settings → Instabox off means local with reason "Instabox unavailable (turned off in Settings)". A local Project from `start_project` is not a Session, so its reason and code ride on its pane (`shephrd_runner_*` stamps, also for a launch queued by the local-agent limit) and arrive as `Orchestrator.placement`; `execution.reason` / `code` / `chosenBy` read it, so its row shows the runner line. The Ideas pipeline is not covered (Ideas jobs run in local idea folders and are not Sessions; follow-up).

## Cloud Sessions (`runner: 'cloud'`)

One route of its own (`POST /agents/:paneId/reconnect`, below). A cloud Session is started by the Workspace agent's
`spawn_session` tool with `runner: 'cloud'` (default `local`, unchanged) and shows up in `/state` as an ordinary tab
Session whose `session.cloud` is set:

```ts
SessionInfo.cloud?: { box: string; provider: 'instabox'; link?: CloudLink; chat?: CloudChatState }   // from the pane stamps shephrd_runner=cloud, shephrd_box
CloudLink { state: 'reconnecting' | 'paused' | 'deleted' | 'detached'; detail: string; canReconnect: boolean; since: number;
            attempt?: number /* reattach attempts made so far */; nextAt?: number /* next attempt, epoch ms */;
            canReset?: boolean /* the prompt can't be read after 5 attempts in a row: offer Reset tab (?fresh=1) */ }
CloudChatState { source: 'transcript' | 'screen' | 'none'; reason?: 'mirror-down' | 'reading-failed' | 'no-transcript'
                 | 'box-paused' | 'box-deleted' | 'idle-empty'; readAt?: number; screenAt?: number; failures?: number; nextReadAt?: number }
```

- **The chat does not need the mirror.** A cloud Session's chat (`GET /agents/:paneId/content`, `/sessions/:id/chat`,
  SSE `messages`) is the box's own Claude transcript, read over exec (`server/src/cloud/transcript.ts`) and parsed by the
  same `TranscriptTracker` as a local one, so it keeps working when the `instabox ssh` mirror is down and recovers by itself
  after a box restart or a network drop. Reads are capped per box (2 s while the agent works or the Session is open,
  15 s idle), and only from a box the provider lists as running (an exec would wake a paused one), redacted, and a failed or slow read keeps the messages already read
  (`chat.reason: 'reading-failed'`, `failures`, `nextReadAt`). Only when the box has no transcript yet is the chat the
  mirror's last screen (`terminal` content, `chat.screenAt` says how old); that fallback is counted in
  `/stats/transcripts` as `cloud-exec` (a miss), beside the by-design `cloud-pane`. `chat.reason` tells the empty states
  apart (`readAt` comes only with `reading-failed`). `sessionId` is `box:<box>:<transcript file>`, so a cleared or restarted
  Claude is a new session to the apps. The reasons: `mirror-down` (the link has `attempt` / `nextAt`), `no-transcript`, `box-paused`, `box-deleted`, `idle-empty`.
- **Reproduce with the mirror down.** Start a cloud Session, then end its `instabox ssh` on the Mac (`pkill -f 'instabox ssh'`,
  or sleep the Mac / drop the network). The chat keeps updating from the box; `session.cloud.link` shows
  `reconnecting` with the attempt count and `chat` has `reason: 'mirror-down'`. Block the exec as well (stop the box's
  network) and the chat keeps its last messages with `reason: 'reading-failed'`, then catches up when it returns.

- **Reconnecting.** The tab's pane runs `instabox ssh <box> -- -t -o ForwardAgent=no -o ClearAllForwardings=yes -o
  ServerAliveInterval=15 -o ServerAliveCountMax=8 tmux new-session -A -s agent`, between two `printf`s that reset
  the terminal modes a remote tmux sets (mouse tracking, bracketed paste, scroll region, alternate screen): the one
  after ssh is what a drop runs next, so the tab is left at a clean prompt, and mouse reports that land before Enter
  attach to that `printf`, never to the session name. The keepalives carry it through up to
  2 minutes of lost network. When the ssh still ends (the Mac slept, the network reset), the box and its agent keep
  running and the pane is left at this Mac's shell. The server (`server/src/cloud/reattach.ts`) looks at every pane
  stamped `shephrd_runner=cloud` + `shephrd_box` every 5 s and sets `session.cloud.link` while one is not attached
  (absent when attached):
  - It reads herdr's `pane.process_info`. The foreground process group being the pane's login shell alone is a drop;
    `ssh` / `instabox` in the foreground is attached, unless its command names another tmux session than `agent`
    (`stray`: shown `detached`, never typed into; type `exit` in the tab); anything else means you are running
    something there.
  - For a dropped pane it asks Instabox for the box's state (a list, which never wakes a box), at most every 30 s. `paused` (paused or
    stopped) and `deleted`: nothing is typed. No "Needs you" card is raised for any link state (the cards read off the tab's
    screen are still not shown while a link is set, but a prompt the agent's hooks captured keeps its card, so a paused
    Session that was waiting on you shows the real question). A deleted box is reported once to the Workspace agent as
    a `[report]`, which closes the Session (its work is on its pushed branch or PR). A message to the Session wakes a paused box, and the tab then reconnects by itself.
  - For a running box (`reconnecting`) it reads the pane's last lines. Only an ssh disconnect message followed by one
    line (the prompt, or text left on it), unchanged for 4 s, is typed into (or its own earlier attach line that failed,
    followed by the prompt it was typed at). The box's state is asked again right before typing. Then Ctrl+C is sent
    twice: on an empty line each draws a fresh prompt, so the last two lines being the same prompt shows the line is
    empty (text left on it is cleared; nothing is remembered about the prompt, so any tab works at its first drop).
    If that can't be shown nothing is typed. Otherwise it types the same fixed attach line, and presses Enter only when
    the line reads exactly "<prompt> <attach line>" (else Ctrl+U clears it). The line is built from
    the box id alone; nothing from a request, a pane or a box goes into it. Every read of the screen leaves out mouse
    reports (also when wrapped across rows) and tmux's default status row, which a dropped tmux leaves pinned under
    the prompt.
  - Retries wait 15 s, 30 s, 60 s, 2 min, then 5 min, with no cap while the box runs. A tab that is still down after
    15 minutes is reported once per episode to the Workspace agent (a `[report]`, never a card). The count starts over once the tab has stayed attached for 10 minutes, or
    when the box was seen paused and runs again.
  - `detached`: you typed or ran something in the tab after the drop, or something is running in it. Something *running* (a foreground process) is never typed into: the text says so and offers Reconnect. Text or a command left at the shell is retried by itself once the screen has sat unchanged for 60 s: the line is cleared, the fixed attach line typed, on the normal backoff; the text names the time and attempt ("will clear the line and reconnect at HH:MM (attempt N)"). A pane herdr can't classify, or one that made no attempt, is escalated with the reason ("No attempt yet: …"), never as a bare "0 attempts".
    Shephrd leaves the tab alone, with no card; **Reconnect** (`POST /agents/:paneId/reconnect`, also what
    `/agents/:paneId/prompt/answer` `{optionIndex: 0}` does for such a pane). Reconnect clears the prompt line (Ctrl+C)
    and types the attach line; it still refuses while something runs in the tab or the box is not running, and it
    answers 200 only once the line ran (409 with the reason when the prompt couldn't be shown empty or the line never
    echoed). After 5 attempts in a row that typed nothing the link has `canReset` and says so: **Reset tab**
    (`POST /agents/:paneId/reconnect?fresh=1`) clears the pane's screen (herdr `pane.clear`) and then reconnects.
  - While a link is set, `/agents/:paneId/keys` and `/agents/:paneId/prompt/answer` type nothing into the pane (409).
    Messages are unaffected: they go into the box over exec.

- **Talk-back.** The box never connects to the Mac. In the box the shephrd plugin (`SHEPHRD_CLOUD=1`) appends
  `{id, ts, kind: 'report'|'plan'|'hook', body}` lines to `~/.shephrd/outbox.jsonl`; the server's bridge reads them over
  `instabox exec` and posts each one, once, to its own `/api/mcp/report`, `/api/mcp/plan` or `/api/hooks/claude` on
  127.0.0.1 with `X-Shephrd: 1` and the tab's pane as `X-Shephrd-Pane`. The kind alone picks the route, so a box can
  reach no other route, and `guard.ts` is unchanged. Hook events also set the pane's herdr state (`pane.report_agent`).
- **Calls (return channel).** Every other shephrd tool works from a box too. The plugin appends
  `CloudCall {id, v, ts, kind: 'call', tool, args}` (`v` = `OUTBOX_PROTOCOL_VERSION`, 1); the server maps the **tool name**
  to one fixed route (`server/src/cloud/calls.ts`), runs it on loopback as the mirror pane (GET or POST, the same route
  the local plugin calls: `hierarchy`, `read_agent` (`/mcp/agents/:paneId`), `list_open_cards`, `recall`,
  `read_playbook`, `list_artifacts`, `read_artifact`, `list_reminders`, `answer_question`, `ask_decision`, `update_playbook`,
  `message_project`, `add_routine`, `add_reminder`, `cancel_reminder`, `snooze_reminder`, `book_meeting`,
  `ask_alignment_question`, `finish_alignment`, `start_idea_from_description`, `graduate_idea`, `report_to_workspace`,
  `report_plan`, `close_worker`, `message_worker`, and as detached handlers that may take minutes `start_project` and `spawn_worker`), and writes `CloudReply {id, v, ok, status, result | error}` into the box at
  `~/.shephrd/inbox/<id>.json` (tmp then rename, over the channel or exec stdin). Path and query params are built from validated args;
  a line with any other key (a route, method, header), an unknown tool, bad args or another `v` gets an `ok: false`
  reply (400/404) and runs nothing (a tool in `NOT_YET` would answer 501; none is left). `request_secret` runs a
  handler (open → poll → close; the value goes into the box only: "Secret requests" above). Args
  strings are capped at 32 KB, lines at 64 KB, replies at 256 KB (413). At most once per id. The box is read every 1 s
  while a call is open or was made in the last 10 s, else 3 s; while its push channel is up (working or blocked boxes:
  one ssh process whose relay sends new outbox lines at once and writes the replies, `server/src/cloud/channel.ts`) the
  read is a 30 s safety net. The plugin waits up to 60 s (15 s for reports) and then
  returns `{pending: true, id, note}`. Old `report` / `plan` lines still work (run as those tools, no reply).
- **File pull (#189).** `publish_artifact` and `report_to_workspace` `media` paths from a box are the box's paths: the
  plugin adds the box's `cwd` and the server pulls the files over `instabox exec` (`server/src/cloud/pull.ts`), never
  resolving a box path on the Mac. In the box, the path is `realpath`'d and must be inside the box user's `$HOME` or
  `/data/work` (no `..`, no symlink escape); sizes come from `stat` before any bytes are sent, then the bytes travel
  base64 on stdout in reads of at most 4 MB per exec, each file re-checked (same realpath, no symlink) and its size
  verified on arrival. `publish_artifact`: a file or folder, **16 MB** total and 200 files at most (folders skip
  dotfiles, `node_modules`, symlinks), staged in `<dataDir>/cloud/pull/` (a publish root only for a cloud Session's
  mirror pane), then `POST /api/mcp/artifacts` as the mirror pane; same `art-…` reply as locally, `id` republishes,
  `content` goes straight through. A refused pull is `ok: false`, status 422, with the reason. `report_to_workspace`:
  each media `path` (an image or video by `MEDIA_TYPES`: png jpg jpeg gif webp heic mp4 m4v mov webm) is pulled, at
  most **50 MB** per file, into the media store (`<dataDir>/media/<hash>.<ext>`) and the report is posted with those
  core-side paths, so cards and chat show it. A media path that can't be pulled (wrong type, oversize, outside, missing)
  is dropped, never forwarded, and named in the reply's `mediaSkipped`; the rest goes through. A report without media
  paths is the same single POST as before (the box `cwd` is dropped). The plugin waits up to 180 s for a publish.
- **File hand-off (`upload_artifact`, `attach_release_asset`).** A Session hands a file (a release zip built in its box)
  to the server, which keeps it and can attach it to a GitHub Release with its own `gh` login (a box's `GH_TOKEN` is a
  proxy placeholder that gets 401 on uploads.github.com, and the server's tokens never go to a box). Files live in
  `<dataDir>/artifacts/<requestId>/<id>/<name>` (`up-<hex>` ids; `<id>.json` record, `<id>.part` while open), at most
  **200 MB**, kept **14 days** (open parts a day; swept on start and every 6 h). Routes (as the caller's pane):
  `POST /mcp/uploads {name, size, sha256, purpose?}` → `{id, received, size, chunkBytes}` (the same file from the same
  Session finds its open upload: that is the resume); `GET /mcp/uploads/:id`; `POST /mcp/uploads/:id/chunk?offset=N`
  (`application/octet-stream`, ≤ 5 MB; a wrong offset is 409 with `received`); `POST /mcp/uploads/:id/complete` →
  `{id, path, sha256, size}`, or 422 `sha256 mismatch` (nothing is kept). Only the Session that made an upload (or the
  Workspace agent of its Workspace) can touch it. `POST /mcp/release-assets {artifactId, repo, tag | releaseId,
  clobber?}` runs `gh release upload` on the server; `repo` must be one of the caller's Workspace's repos (403
  otherwise), the file must be in the same Workspace, and `releaseId` is resolved to its tag first. In a box,
  `upload_artifact {path, purpose?}` is a handler: the server hashes the file in the box, opens the upload, reads it in
  4 MB slices over exec (the `pull.ts` scripts, re-checked each time), retries a failed slice with backoff and, when the
  retries run out, keeps the part: calling again with the same path resumes (`resumedFrom` in the reply). A local
  Session's plugin does the same over HTTP. **A Session is not closed (`closeSession`, even with `discard`) and its box
  is not deleted (`CloudBoxes.close`, Worker release) while one of its uploads is in flight**: a lease while the box pull
  runs, or a chunk in the last 2 minutes. The Workspace agent has `attach_release_asset` too. The plugin waits up to 20
  min for an upload and 12 min for an attach.
- **Workers and Projects from a box.** `spawn_worker` and `start_project` from a box go to `/mcp/workers` /
  `/mcp/projects` as the mirror pane, so scope decides exactly as for a local pane. A box never makes a box and never
  holds Instabox credentials: the core makes the new (sibling) box. Their body is only the tool's own fields, and the
  plugin waits up to 12 min for the reply. A Worker's mirror pane is re-tracked at boot from the herdr snapshot (it is not
  an Orchestrator), and its box is never reaped while that pane exists.
- **Hooks (#191).** A box sends every Claude Code hook event (SessionStart, UserPromptSubmit, PreToolUse, PostToolUse,
  Notification, PreCompact, Stop, SubagentStop) as a `hook` line to `/api/hooks/claude`; PreToolUse and PreCompact set
  the pane working. The prompt hook's calls run the "Pending prompts" routes as the mirror pane:
  `hook_prompt {inputJson, waitSeconds}` → `POST /api/hooks/claude/prompt` (`inputJson` is the hook input as a JSON
  string, parsed here; `waitSeconds` clamped to 5–540), `hook_prompt_poll {id}` → `POST /api/hooks/claude/prompt/:id/poll`
  (run beside the box's reads), `hook_prompt_close {id}` → `…/close`; `id` must be a UUID. Replies that land after the
  plugin returned `pending` reach the model from the box's own UserPromptSubmit (`additionalContext`) and Stop
  (`decision: "block"`) hooks, framed as data from Shephrd and capped; nothing is typed into the pane.
- **Prompts.** `POST /agents/:paneId/prompt`, `send_to_session` and every other Message to a mirror pane go into the box
  over `instabox exec`, not through the pane (`server/src/cloud/prompt.ts` `promptPane`): herdr's `agent.prompt` refuses a
  mirror pane, whose foreground process is `ssh`. In the box the script checks that Claude Code is in the foreground of
  the tmux pane and no dialog is open, pastes (bracketed, control characters dropped), presses Enter, and waits up to
  8 s for Claude Code's transcript to show the Message as a user turn, or queued when it is mid-turn. Nothing is ever
  typed into the Mac's pane. Errors: `box_unreachable` (exec failed; not confirmed), `box_no_agent`, `agent_blocked`,
  `box_unconfirmed` (typed, never taken), `box_error`. A slash command is confirmed by leaving the composer. One Message
  at a time per box; a delivered one marks the box working so the bridge polls it.
- **Prompts in the terminal.** A prompt no hook holds (a hook card that timed out after `SHEPHRD_PROMPT_WAIT_S`, folder
  trust, a y/n) is read off the mirror tab while that is proven current (a box read showed the same screen within 60 s, link clear,
  foreground the ssh to that box, checked before and after the read), else off the **box's** tmux, and always answered in
  the box, never typed into the tab (`server/src/cloud/box-terminal.ts`, routed by the
  pane's `shephrd_runner`/`shephrd_box` stamps): the Needs-you screen card, the chat prompt card
  (`GET /agents/:paneId/prompt`), both answer routes and Session liveness use it. One exec reads the last 60 rows
  (`capture-pane -p -J`, ≤ 32 KB from the box), redacted and trimmed to 120 lines / 40 KB on the server. An answer is one
  exec that types only when Claude Code is the tty's foreground process and the screen's tail is still the one the server
  checked; keys are tmux key names from a fixed list, text is `send-keys -H` hex with control characters dropped, and it
  queues with Messages (one writer per box). Per box: the state from the provider's list (a paused box is never woken),
  concurrent reads share one exec, a read is reused for 1.5 s (a menu watch 15 s), at most 40 read execs a minute. When
  the box can't be read, the tab's screen is used for **reading** only while its link is clear and its foreground is the
  ssh to that box (liveness alerts then say "read from its mirror tab"; box reads say "read from its box"); otherwise
  nothing is read, no card is made, and an answer is 409. Nothing on a prompt path is ever typed into a mirror tab.
- **Close.** `POST /sessions/:id/close` and `close_session` check the box for uncommitted or unpushed work over exec and
  refuse (`closed: false` with the reason) unless `discard: true`; then the box is deleted and the tab closed. A box that
  can't be read is never treated as safe. Reopening a closed cloud Session is not supported.
- **Default runner.** With Settings → Instabox on (below), `spawn_session` without `runner` and `start_project` use a box.
- **Caps.** `SHEPHRD_CLOUD_MAX` (4 boxes alive at once) and `SHEPHRD_CLOUD_DAILY_USD` (5) refuse `spawn_session` with a
  reason (leased Macs on the account don't count; Settings → Instabox overrides both) (the agent then runs it locally), and `spawn_worker` / `start_project` from a box the same way; at 80% of the daily cap the spawn result carries a `warning`.
- **Config.** `SHEPHRD_CLOUD_SNAPSHOT` (from `npm run cloud:snapshot -w @shephrd/server -- <owner/repo>`),
  `SHEPHRD_CLOUD_TEMPLATE` (`agent-browser` when no snapshot), `SHEPHRD_CLOUD_VCPUS` / `_MEM_MIB` (2 / 4096),
  `SHEPHRD_CLOUD_DEPS` (`foreground` makes a new box finish `npm ci` before its agent starts; by default it runs in the
  background and the agent's shell waits for it when a command needs it),
  `SHEPHRD_CLOUD_AUTO_SUSPEND_MIN` (10), `SHEPHRD_CLOUD_CLAUDE_SECRET` / `SHEPHRD_CLOUD_GH_SECRET` (Instabox Secret names,
  `CLAUDE_CODE_OAUTH_TOKEN` / `GH_TOKEN`), `SHEPHRD_CLOUD_CHANNEL=0` (no push channel, polling only). Token values are never passed by Shephrd.

## Server setup

Whether the machine this server runs on has what Shephrd needs: GitHub's CLI and at least one harness, installed and signed
in. The Mac app shows nothing else until it does (`mac/…/Views/Setup/`). Wire types: `packages/shared/src/setup.ts`. Code:
`server/src/setup/`. Localhost and full-scope devices; not on the phone's allowlist. No route returns a token.

| Method | Path | What |
|---|---|---|
| GET | `/setup` | `SetupStatus`: `ready` and, per tool (`gh`, `codex`, `claude`, `devin`, `opencode`, `nomac`), installed, signed in, what `start` is doing, a pending sign-in's page and code, the last error. Checks are cached for 10 s |
| POST | `/setup/:tool/start` | Installs the tool when it is missing, then signs it in. Answers at once; a running job is left alone. Poll `GET` every 2 s. 400 for `devin` and `opencode` (detected only), 404 for an unknown tool |
| DELETE | `/setup/:tool/start` | Cancels it |
| POST | `/setup/:tool/code` `{code}` | Claude Code: the code its page showed, written to the waiting CLI's stdin. 409 when no sign-in is waiting for one |

- **Ready** = `gh` and any one harness. NoMac and Instabox are optional. A sign-in that couldn't be checked (offline, a
  timeout) is `signedIn: null` and counts: only a known sign-out blocks. `gh`'s token is checked with GitHub (a 401 is a
  sign-out); Codex must be on a ChatGPT sign-in, the one Shephrd starts it with.
- **Installs** go into `~/.local`, without sudo: `gh` from its latest release (SHA-256 checked), Codex, NoMac and acpx from
  npm, Claude Code from its own installer. Codex and Claude Code also get the Shephrd plugin.
- **Sign-ins** are run by the CLI itself; the page must be on that tool's own host. After one, `gh` becomes git's credential
  helper, and a harness becomes primary for each level whose current primary can't run here.

## Updates

How far the running server is behind `origin/main`, and applying it. Wire types: `packages/shared/src/update.ts`. Code:
`server/src/update/`. Localhost and full-scope devices; not on the phone's allowlist. Nothing in a request chooses what is
installed: it is always this checkout's `origin/main`. The Mac app is not updated here: see "App releases".

| Method | Path | What |
|---|---|---|
| GET | `/update` | `UpdateStatus` from what is known; fetches main in the background when the last fetch is over 30 min old |
| POST | `/update/check` | Fetches main, then the same |
| POST | `/update/server` | Fast-forwards the server's checkout, runs `npm ci` when the lockfile changed, and exits for launchd / systemd to restart it. Answers once it is under way. 409 with the reason when it can't |

- **Available** only when main has changes for the server and everything in the running commit is already in main (as an
  ancestor or squashed). A branch build is `custom` and is never replaced.
- **The server is only updated** when launchd or systemd started it, its checkout is detached or on `main`, and nothing in it
  is uncommitted. A failed `npm ci` puts the old commit back. A checkout pulled by hand just gets the restart.
- **Every connected app is told** on `GET /events` with `ServerLifecycleEvent`, `{type: 'server-lifecycle', phase, step}`:
  `updating` with each step (`Checking`, `Downloading`, `Installing dependencies`), `restarting` just before the process
  exits (the update's last step, or a `SIGTERM` / `SIGINT`: the server writes the event and starts leaving 250 ms later), and
  `ready` when an update ended without a restart (it failed). Nothing replays it: an app that connects mid-update reads
  `running` from `GET /update`. The Mac shows it as a banner ("Updating …", "… is restarting") in place of "unreachable".
- **The server ends its own children before it exits** (`server/src/shutdown.ts`, both ways out): its Claude turns and
  their MCP servers, eve, acpx, host-cli runs, setup and cloud CLIs, and the Terminal tabs' shells get `SIGTERM`, and
  `SIGKILL` after 2 s. So it is gone in under 3 s and the supervisor has no child to wait for. It answers nothing in that
  time. herdr and the agents under it are never signalled.

### Self-update and housekeeping

The server updates itself while it is idle (`server/src/update/auto.ts`, `idle.ts`, `housekeeping.ts`). A timer asks the
**idle gate** every `intervalMin` minutes; only when nothing has happened for `quietSec` does it fetch main, fast-forward the
checkout, run `npm ci` when the lockfile changed, run housekeeping, and restart through launchd / systemd. A busy server does
none of it and tries again next round; the gate is asked again right before the checkout moves (the fetch in between is the
race), and a server that got busy then is left untouched. Everything `POST /update/server` refuses (dirty checkout, not on
main, commits not in main, unsupervised) is refused here too; a failed `npm ci` puts the old commit back. It never merges,
stashes, drops or forces.

- **Idle** means none of: a herdr agent (Session, Project, Worker, local or cloud) `working` or `blocked`; a Workspace agent
  working, starting, waiting, with a queued turn or an open approval, or switching its harness/model (`config.phase` `switching`); a cloud Session whose mirror pane isn't attached to its box (`cloudLink`); a routine/reminder run `fired` in the run log; a live
  call; the load guard not `ok`, with launches queued, or paused by the user; herdr not read yet.
- **Housekeeping** runs after the update and before the restart (and once a day on its own when nothing is pending), each step
  only while still idle: `herdr update` (herdr's own upgrade path, never forced; a running herdr keeps its old version until
  it restarts, and the server never restarts herdr), then the cleanup. The cleanup allowlist is: the old update worktree
  `<dataDir>/update/app` (through `git worktree remove` without `--force`, so unsaved work stays), `shephrd-*` entries in
  the OS temp dir older than `tmpKeepDays`, rotated `<dataDir>/logs/server.log.*` older than `logKeepDays`, and a live
  `server.log` over `logMaxMb` (its last 5 MB go to `server.log.1`, then it is truncated). Never branches, other worktrees,
  sessions, user files or anything in the primary checkout; symlinks are never followed.
- **Logged** to the server log (`[auto-update]`) and to the action audit (`GET /supervisor/actions`, `who: "updater"`:
  `update-start`, `herdr-update`, `cleanup`, `update-done`, `update-failed`). After the restart the first Workspace agent gets a
  `[shephrd]` report that the server updated itself.
- **Settings** in `<dataDir>/auto-update.json` (read every round; a missing or broken file keeps the defaults):
  `enabled` (**false**: set `{"enabled": true}` to turn it on), `intervalMin` (10), `quietSec` (120), `herdr` (true), `cleanup` (true), `tmpKeepDays` (3), `logKeepDays` (14),
  `logMaxMb` (50). `SHEPHRD_AUTO_UPDATE=0` forces it off whatever the file says. Off by default: an idle update restarts
  the server onto new `main`, which is a deploy, so the user opts in. Restart is an exit that the supervisor turns into a
  restart (`Restart=always` on the prod system unit `shephrd`); it never shells out to `systemctl`. It does nothing on a
  server that launchd or systemd didn't start.

## App releases

The Mac app updates itself from GitHub Releases of `makerdock/shephrd` (`.github/workflows/mac-release.yml`, cut with
`scripts/release.sh vX.Y.Z`; `VERSION` is the one source of the version). Wire types: `packages/shared/src/release.ts`
(Swift mirror `mac/…/Models/Release.swift`). Code: `server/src/update/releases.ts`.

The app asks GitHub's API unauthenticated first (a public repo). A private repo answers 404, so it asks the paired server,
which reads through its own `gh` login. Localhost and full-scope devices; not on the phone's allowlist. Neither route ever
returns the token: the token goes only to api.github.com, once per download address.

| Method | Path | What |
|---|---|---|
| GET | `/releases/latest` | `{release: ReleaseInfo \| null}`: tag, version, notes, page URL and assets (id, name, size, public URL) of the newest published `vX.Y.Z` release (no drafts or pre-releases); null with none yet. Cached 60 s. 502 when `gh` can't read it |
| GET | `/releases/assets/:id/url` | `{url, expiresInSeconds}`: the signed `*.githubusercontent.com` address of one asset of that release, fetchable with no header. 400 for a non-numeric id, 404 for an asset not in the newest release, 502 when this server isn't signed in to GitHub |

Assets of a release: `Shephrd-<version>.zip` (the app, `ditto`-zipped), `Shephrd-<version>.zip.sha256` (`shasum -a 256` output),
`Shephrd-<version>.dSYM.zip`.

## API level

How the Mac app tells a server it can't work with from one that is only a few commits behind (`ApiCompat` in
`packages/shared/src/server.ts`, `API_COMPAT` in `server/src/server-info.ts`; the app's side is `AppCompat` in
`mac/…/Store/VersionMismatch.swift`). `GET /server` carries `api: {level, minApp}`.

- **Raise `level`** with a server change the app then requires, and the app's `AppCompat.minServer` with it. **Raise
  `minApp`** with a server change that breaks older apps, and the app's `AppCompat.level` with it. Nothing else moves
  either, so an ordinary newer main never asks anyone to update.
- **The server is behind** when its level is below the app's `minServer`, or it answers a required GET (`/setup`,
  `/update`) with Express's own "Cannot GET" 404 (a server from before levels). **The app is behind** when the server's
  `minApp` is above the app's level.
- **Never a mismatch**: a server that is down, failing, or refusing the token (only a no-such-route 404 counts); a side
  that is a branch build (`custom`) or already runs main (updating couldn't help); an app that isn't a clean bundle.
- The Mac shows an overlay over the window with one button: `POST /update/server`, or the app's own release install (see "App releases"). A server with no
  `/update` gets a fixed one-line command to copy instead (Terminal on the Mac; over `ssh root@<host>` for a deploy/vps box).

## Moving Workspaces (between machines)

A project moved from one Shephrd server to another. The Mac relays: it reads from the source and writes to the destination;
no server fetches a URL it was handed. Wire types and the contract: `packages/shared/src/migration.ts`. Code:
`server/src/machine-move/`. Loopback and full-scope devices; not on the phone's allowlist. Nothing is pushed over SSE: poll
the two lists.

Either side:

| Method | Path | What |
|---|---|---|
| GET | `/migration/inventory` | `MigrationInventory`: every Workspace with records, open or archived, and what blocks it |
| GET | `/migration/storage` | `MigrationStorage`: the tighter of the data folder's and code folder's volumes |

Source:

| Method | Path | What |
|---|---|---|
| POST | `/migration/exports` `{workspaceIds}` | 202 `MigrationExport[]`. A `scanning`, `ready` or `moved` export comes back unchanged; a `blocked` or `failed` one is scanned again under a new id |
| GET | `/migration/exports`, `/exports/:id` | The latest per Workspace / one |
| GET | `/migration/exports/:id/manifest?offset=` | Raw bytes from `offset`, at most 4 MB (`Content-Length` says how many). 416 at or past the end, 409 when it isn't ready |
| GET | `/migration/exports/:id/blobs/:sha256?offset=` | The same for a file. 409 when the file changed since the scan; the export becomes `failed` |
| POST | `/migration/exports/:id/recheck` | Before a move starts: `failed` with "The project changed since it was scanned. Scan it again." when a branch, the stash list, uncommitted work, a file or an agent did |
| POST | `/migration/exports/:id/receipt` `MigrationReceipt` | `moved`, and the list items of the Projects the manifest named archived (restorable; a Project started since stays listed). 409 with the reason, "Nothing was archived", unless the export id, manifest hash, every table's row count, the file count and every branch, stash and snapshot head match the export, the receipt comes from another server, and nothing changed since; the export stays `ready`. The same receipt again gives the same answer; another one after `moved` is 409 |
| DELETE | `/migration/exports/:id` | Drops the staged files only. 409 once `moved` |

Destination:

| Method | Path | What |
|---|---|---|
| POST | `/migration/jobs` `MigrationJobRequest` | 202 `MigrationJob`. The same export is the same job; other contents for it are 409 |
| GET | `/migration/jobs`, `/jobs/:id` | |
| PUT | `/migration/jobs/:id/manifest?offset=`, `/blobs/:sha256?offset=` | A chunk of raw bytes, at most 4 MB (413), any content type but JSON (415) → `MigrationUpload`. 409 `{error, stored, complete}` when `offset` isn't the stored length or nothing is being received; 422 with problem `checksum` when a finished file is damaged (dropped: send it from 0); 507 when the disk is full |
| POST | `/migration/jobs/:id/start` | 409 until the manifest and every file are here |
| POST | `/migration/jobs/:id/retry` | Goes on from the first step that isn't done; a cancelled job starts over |
| POST | `/migration/jobs/:id/pause` | After the step under way |
| POST | `/migration/jobs/:id/cancel` | Removes the job's staging and placed files, never a checkout, branch or worktree. 409 once the records are imported |
| POST | `/migration/jobs/:id/assist` | An agent in the checkout, for a failed `restore` or `verify` (409 otherwise, or without Claude Code). Only the step's own check marks it solved |

- **Steps**: `preflight → transfer → clone → restore → import → verify → receipt`. Free space is read before each; short of it is
  `paused`, never `failed`. `auth` problems are `blocked` with the command to run.
- **What moves**: records, artifact and upload files, every local branch, stash and worktree's uncommitted work (staged and
  unstaged together). Ignored files, submodule contents, unpushed tags and Git LFS contents don't; each is a counted exclusion
  or a blocker.
- **Nothing here is overwritten**: a clashing branch lands as `migrated/<branch>`, uncommitted work for a folder that exists as
  `migrated/wip/<branch>` (both in `renamedBranches`).
- **Open Sessions** arrive closed with a handoff, which is their first message when reopened (once). Nothing starts by itself.
- **States.** Export: `scanning → ready | blocked | failed`, `ready → moved`. Job: `running` (a step under way), `waiting`
  (receiving files, or a damaged file to send again), `paused` (disk, or asked to), `blocked` (`auth`, `conflict`), `failed`
  (`network`, `verify`, `internal`, `incompatible`), `cancelled`, `done`. Problem codes and their state: `disk` → `paused`,
  `auth` / `conflict` → `blocked`, `checksum` → `waiting`, the rest → `failed`; `command`, when set, is shown and copied,
  never run. A failed step's message names it ("Getting the repository from GitHub failed: …").
- **Export blockers** (`kind`): `no-remote`, `missing-folder`, `agent-working`, `git-operation` (merge, rebase, cherry-pick,
  revert, bisect), `credential-file`, `submodule`, `lfs`, `unreadable`, `too-large`. Each has its paths. A `recheck` or a
  receipt refused for a busy agent says `changed since it was scanned (an agent is working: <names>)`.
- **Limits** (`manifest.ts` `LIMITS`): a chunk 4 MB; a manifest 64 MB (refused at `POST /jobs` with 413, and at the scan); a
  file 4 GB; 200,000 rows a table; 20,000 files; one text value 2 MB; 20,000 refs; a receipt 200 KB. A manifest is refused
  before anything is written for another `format` or `version`, an unknown table or column, an oversize value, another
  project, or bytes whose hash isn't the job's (422 `checksum`). A file path must be relative, forward slashes, no `.`, `..`
  or empty segment, no segment starting with `.git` (so `.github` and `.gitignore` too), at most 512 characters, and no two
  paths may differ only by case or Unicode normalisation.
- **Free space** is read before each step against `MigrationJobRequest.estimate`, which the relay sends: the destination
  doesn't recompute it from the manifest's file sizes, so a request with a zero estimate is only stopped by a real full disk
  (507 while receiving, `disk` after).
- **Facts that are easy to get wrong.** The git bundle carries file contents as they are: record redaction doesn't apply to
  it; a commit GitHub lacks that holds a credential blocks the export instead. The source's git config, credential helper
  and hooks never move; the destination's `origin` is the clean URL it cloned from. For a paired full-scope device the
  remote audit log has one line per write (device, method, path, time), so export ids, job ids and file hashes appear in
  it; query strings (`offset`), bodies and tokens don't. Reads of an export are GETs and are not audit-logged.
- **Limits of the feature.** Uncommitted work arrives unstaged. The source keeps running: its Sessions, reminders and
  routines are not stopped, and nothing on it is deleted (archived list items can be restored). Reminders arrive paused;
  routines don't move (counted in the exclusions); the destination's global playbook is never touched, and a Workspace's
  own override arrives only where it has none. A source that changed after the final recheck refuses the receipt, so it
  can't be archived automatically: scan it again, or archive it by hand.
- **Tests.** The fault matrix runs two real server processes (`server/scripts/migration-fixture.ts`):
  `machine-move/two-servers.test.ts`, `faults.test.ts`, `scope.test.ts`. One whole move with its record:
  `node --disable-warning=ExperimentalWarning scripts/migration-e2e.ts` (docs/screens/workspace-migration/).

## Instabox

Settings → Instabox: connect the account cloud Sessions run on, and send the orchestrator's Sessions there by default.
Wire types: `packages/shared/src/instabox.ts`. Code: `server/src/cloud/{service,routes,prefs,default-runner}.ts`. Localhost
and full-scope devices; not on the phone's allowlist (the phone changes only the switch and caps, through
`/api/settings/phone`, "Phone settings"). No route returns a token.

| Method | Path | What |
|---|---|---|
| GET | `/instabox` | `InstaboxStatus`: CLI, account, a pending sign-in, whether each Secret is set (on the right hosts), `ready`, the switch, the limits, boxes alive |
| POST | `/instabox/login` | Starts `instabox login` (device code) and answers with `login {url, code}`; a running one is reused. Without the CLI it answers `installing: true` at once, installs it (npm, into `<dataDir>/tools/instabox`; the user's own `instabox` on PATH is always preferred) and starts the sign-in itself. Poll `GET` until `login`, then `account`, is set |
| DELETE | `/instabox/login` | Cancels it (an install under way finishes but starts no sign-in) |
| PUT | `/instabox/github` `{token}` | Checks a PAT with GitHub, saves it as the GitHub Secret (`GH_TOKEN`, hosts `github.com` and `api.github.com`) → `InstaboxTokenResponse`: `owners`, and `unreachable` (open Workspaces' repos it can't see) |
| POST | `/instabox/github/cli` | The same with the server machine's `gh` sign-in: OAuth, every org the user is in (an org may still block it). 409 when `gh` is signed out |
| PUT | `/instabox/claude` `{token}` | Saves a `claude setup-token` token as the Claude Secret (`CLAUDE_CODE_OAUTH_TOKEN`, host `api.anthropic.com`) |
| PUT | `/instabox/settings` `{enabled?, maxBoxes?, dailyUsd?}` | The switch and limits, in `<dataDir>/instabox.json`. `enabled: true` needs `ready` (409); off always works |

- **Tokens** go on stdin to `instabox secrets set`, never argv, and are not stored by Shephrd. A box sees a placeholder.
- **Routing** (`chooseRunner`): an explicit `runner` wins; off → local; on → a box, except a named non-Claude harness, no
  GitHub origin, or no commits, which run locally with `runnerNote` saying why. A refused or failed box is an error, never
  a silent local run; signed out or without the CLI it tells the agent to ask the user to sign in (Settings → Instabox). Workers follow their Project. Tabs the user opens by hand stay local.
- **Limits** saved here win over `SHEPHRD_CLOUD_MAX` / `SHEPHRD_CLOUD_DAILY_USD`. A free plan's one size and 30 min idle
  pause are detected and used.

## Action items (Granola, Wispr Flow)

The Overview's Action items card lists the to-dos for the user that Shephrd pulled out of their **Granola** meetings and
**Wispr Flow** dictation, newest first, beside the Slack card (it follows the same shape; Slack keeps its own routes).
**Read-only on both apps**: Shephrd never posts to or edits either. **Only the extracted to-dos are stored** (SQLite
`action_items`, plus `action_item_seen` keys and `action_item_marks`); the meeting notes, transcripts and dictation are read,
sent once to the cheap model (secrets redacted first) and dropped. Wire types: `packages/shared/src/actionItems.ts`. Code:
`server/src/action-items/`.

- **Granola**: the official public API (`https://public-api.granola.ai/v1`, `GET /notes?updated_after=…` and
  `GET /notes/{id}` only), a personal key (`grn_…`) from `GRANOLA_API_KEY` in the server env or `~/.shephrd/.env`. Ask the
  Workspace agent for it: it uses `request_secret`. Read every 15 min (first read: the last 7 days; notes already read are
  skipped by `id` + `updated_at`). The response field names are read defensively: they were written from the docs, not checked
  against a live key.
- **Wispr Flow**: has no history API, so the Mac app's reader (opt-in, Settings → Apps → Meetings & dictation) opens
  `~/Library/Application Support/Wispr Flow/flow.sqlite` read-only (an undocumented layout; nothing to read with Wispr's "Never
  store" setting) and posts new dictations to the route below. The same route takes Wispr's own **"Download your data"** export.

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/action-items` | | `ActionItemsSummary` from the store; starts a Granola read when the last one is older than 15 min. The result follows as SSE `action-items` |
| POST | `/api/action-items/refresh` | | `ActionItemsSummary` after reading Granola again (waits ≤ 25 s; at most one read a minute; no key → answers at once) |
| POST | `/api/action-items/items/:id/work` | `{workspaceId}` | "Work on it": a ledger request and a `[shephrd]` turn to that Workspace's agent; once only. → `ActionItemResult` `{ok, requestId, summary}` |
| POST | `/api/action-items/items/:id/dismiss` | | Hides the item for good → `ActionItemResult`; 404 for an unknown id |
| POST | `/api/action-items/wispr/ingest` | `{entries: [{id, at, text}]}` or `{export: <data export>}` | `{ok, accepted, items, remaining}`. At most 25 new entries are read a call (`remaining` says how many are left: send the same body again), text cut at 3,000 chars; entries seen before and very short ones are skipped. A body over 256 KB is refused, so split a big export. Not on the phone allowlist; the Mac app only posts to the server on the same Mac |

`ActionItemsSummary`: `sources` (`{source: granola|wispr, state: ready|not-configured|error, lastAt, error}`), `refreshing`, and
`items` (newest first, kept 14 days, dismissed left out): `ActionItem` `{id, source, summary, title, at, work}`. `id` is
`<source>:<note or entry id>:<hash of the summary>` (safe in the path as it is). `work` is the same `{workspaceId, requestId, at, status, orchestratorId,
paneId, sessionLabel}` as Slack's. The same line keeps its id across refreshes; when a Granola note is edited its lines are replaced, except dismissed
or worked-on ones. When the model doesn't answer, sentences that read like a
to-do are used as they are.

## Slack summary

The Overview's Slack card is a **triage list**: the bug reports, feature requests and asks for the user in their Slack
since **whichever is earlier of local midnight today and 12 hours ago** (at 9 AM: since 9 PM yesterday; at 6 PM: since
midnight; the server's time zone), **newest first**. Nothing actionable → `items: []`, and the apps hide the card (no
"all clear" filler). Wire types: `packages/shared/src/slack.ts`. Code: `server/src/slack/`. Read through Composio
(below) with the user's own Slack connection; **reads only on Slack**: the server runs `SLACK_TEST_AUTH` and
`SLACK_RETRIEVE_DETAILED_USER_INFORMATION` (who the user is and their names, once per connection) and
`SLACK_SEARCH_MESSAGES` (sorted by time, ≤ 3 pages of 100, stopping at the window's start) and no other Slack tool. It
never posts, reacts or marks anything read.

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/slack-summary` | | `SlackSummary` from the cache; starts a background read when it is older than 15 min (or not `ready`). The result follows as SSE `slack-summary` |
| POST | `/api/slack-summary/refresh` | | `SlackSummary` after reading Slack again, waiting up to 25 s (`refreshing: true` if it's still going). At most one read a minute, however often it's pressed; within that it answers from the cache |
| POST | `/api/slack-summary/items/:id/work` | `SlackWorkRequest` `{workspaceId}` | "Work on it". Opens a ledger request (`Slack bug report from <who>: <summary>`, status `open`) and sends that Workspace's agent a `[shephrd]` turn: what it is, who asked, where and when, the permalink, the Slack text (redacted) and the request id to pass to `spawn_session`. The agent classifies it and starts a Session as usual. → `SlackItemResult` `{ok, requestId, summary}`; the item now carries `work`. A second call for the same item answers with the same request and sends nothing. 404 for an unknown Workspace or an item no longer in the list; 409 when the agent can't take messages |
| POST | `/api/slack-summary/items/:id/dismiss` | | Hides the item for good (and any later item about the same messages). → `SlackItemResult` `{ok, summary}`; 404 for an item no longer in the list |

Item ids hold `:` and `.` (`<channel id>:<ts>`); encode them in the path. All four routes are also on the LAN.

`SlackSummary`: `state` (`ready`; `no-composio`: no Composio API key; `not-connected`: no ACTIVE Slack connection, so
the app offers "Connect Slack" through `POST /api/composio/connect {toolkit: "slack"}`; `error`: the last read failed,
`error` says why and `items` keeps the last good list), `windowStart`, `generatedAt` (null before the first read),
`refreshing`, `source` (`model`, or `facts` when the triage model didn't answer and items were picked by keywords),
`team`, and `items` (newest first, ≤ 20, dismissed ones left out): `SlackTriageItem` `{id, kind, summary, who, channel,
channelKind, at, permalink, messages, addressed, work}`.

- `kind`: `bug` (something broken, any conversation), `feature` (a new feature or change asked for, any conversation),
  `ask` (a question or request for the user; only from a message **addressed to them**).
- `addressed` (`SlackAddressReason[]`): `dm` (a DM or group DM), `mention` (an @-mention of their Slack user id, read
  from the connection, never hardcoded), `name` (their first, display or user name as a word, e.g. "Utkarsh"),
  `thread` (a reply in a thread they posted in or started).
- **Dedupe**: one Haiku turn reads the window's messages (addressed ones first, the user's own as context) and merges
  messages about the same thing into one item (`messages` counts them); items sharing a message are merged again on the
  server. `id` is the oldest message it covers, so it stays put as newer messages arrive. `who`, `channel`, `at` and
  `permalink` always come from Slack's data, never the model. The model runs again only when the messages changed.
- `work` (`SlackTriageWork`, after "Work on it"): `{workspaceId, requestId, at, status, orchestratorId, paneId,
  sessionLabel}`, the ledger request's live state and the Session it went to (the apps open it). A `request` event for
  it re-pushes the list.
- Marks (dismissed, worked) are kept in SQLite (`slack_triage_marks`, refs only, never message text), 14 days.

The server refreshes on its own every 15 min while Composio is set up. Message text is never logged, and the list is
redacted (`redact.ts`) before it is served; the Slack text reaches only the triage model and, on "Work on it", the
Workspace agent.

## Composio (outside apps)

The Workspace agent, and the Sessions of Workspaces that turn it on, can act in **any** of Composio's 1,800+ apps
(Gmail, Slack, Linear, Notion, Google Calendar, HubSpot…) through [Composio](https://composio.dev)'s hosted sign-in
(OAuth, or a form for the app's API key) and its Sessions MCP server (formerly Tool Router), REST API v3.1. Wire types:
`packages/shared/src/composio.ts`. Code: `server/src/composio/`. Mac: Settings → Apps. iPhone: "All projects" →
Connected apps → Connect an app. Chat: ask the Workspace agent "connect my Gmail".

**The key** (a Composio project key, `ak_…`, from dashboard.composio.dev → your project → Settings → API Keys), first
match wins:

1. `COMPOSIO_API_KEY` in the server's environment (can't be changed from the app);
2. a key saved from the Mac (`PUT /api/composio/key`, checked with Composio first; `<dataDir>/composio.json`, mode 0600);
3. `COMPOSIO_API_KEY=ak_…` in **`~/.shephrd/.env`** (`<dataDir>/.env`, or `SHEPHRD_ENV_FILE`). The launchd server reads it
   at every request, so no restart is needed after adding it. Only `COMPOSIO_API_KEY` and `COMPOSIO_USER_ID` are read
   from that file.

No route, event, log line or error returns the key; `redact.ts` scrubs `ak_…` keys.

**Connections** belong to one Composio user id: `COMPOSIO_USER_ID` (env or `~/.shephrd/.env`) when set, else one made per
install (`shephrd-<8 hex>`). Shephrd makes one Composio session for it (`POST /tool_router/session`, connection
management on) and reuses it while the key and user id match.

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/composio` | | `ComposioStatus`: `configured`, `keySource` (`env`/`file`/`env-file`/null), `envFile`, `userId`, `apps` (quick picks), `connections` (one per app, with `name`, `logo`, `status`; pending sign-ins too), `workspaces` (`{id, name, sessions}`), `error` |
| GET | `/api/composio/toolkits?search=&cursor=&limit=` | | `ComposioToolkitPage`: the catalog (`GET /tool_router/session/:id/toolkits`), searched by name, slug or description, ≤ 50 per page, each with `authSchemes`, `noAuth` and the user's `connection` |
| POST | `/api/composio/connect` | `{toolkit}` (a slug: `gmail`) | `{redirectUrl}`: Composio's hosted sign-in page (`POST /tool_router/session/:id/link`); the app shows as connected once the user finishes there |
| DELETE | `/api/composio/apps/:toolkit` | | `ComposioStatus`: deletes every connection the user has to that app (`DELETE /connected_accounts/:id`); 404 none |
| PUT | `/api/composio/key` | `{apiKey}` | `ComposioStatus`; 401 a key Composio refuses, 409 the key is from the env |
| DELETE | `/api/composio/key` | | `ComposioStatus` (forgets the app's key and the session; a key in `~/.shephrd/.env` takes over); 409 when the key is from the env or the env file |
| PUT | `/api/composio/workspaces/:id` | `{sessions: boolean}` | `ComposioStatus`; 404 an unknown Workspace |
| POST/GET/DELETE | `/api/composio/mcp` | MCP (streamable HTTP) | The MCP endpoint agents connect to (below) |

A key set or removed from the Mac stops the running Workspace agents, so they pick the `composio` MCP server up (or drop
it) on their next turn.

**The Workspace agent's tools** (its in-process `shephrd` MCP server, `composio/agent-tools.ts`): `connect_app {app}`
(a name or slug → the best catalog match → its sign-in link, which the agent replies with as a markdown link; or
"already connected" / "no connection needed") and `list_apps {search?}` (the connected apps, or catalog matches).

**`/api/composio/mcp`** proxies the session's MCP server: Shephrd adds `x-api-key` upstream, so agents only ever see this
localhost URL. Like every write it needs `X-Shephrd: 1` (the guard is unchanged). The caller is named in a header:

- `X-Shephrd-Agent: <workspaceId>`: a Workspace agent (`composioMcpServer` adds it to its `mcpServers` when a key is set).
- `X-Shephrd-Pane: <pane>`: a Claude Code in herdr, through the shephrd plugin's `.mcp.json` (`${HERDR_PANE_ID}`). It
  gets the tools only when the pane is a Session/Project/Worker of a Workspace with `sessions: true`.
- Anyone else, or no key: a local MCP server with no tools (`initialize`, `tools/list` → `[]`), so no failed server shows.

**Outward calls wait for the user.** Every `tools/call` goes through `classify` (`composio/gate.ts`): discovery
(`COMPOSIO_SEARCH_TOOLS`, `COMPOSIO_GET_TOOL_SCHEMAS`, connection links) and app tools whose slug only reads
(`GMAIL_FETCH_EMAILS`, `*_LIST_*`, `*_GET_*`) run at once; anything that sends, posts, creates, updates or deletes, a
non-GET `COMPOSIO_PROXY_EXECUTE`, the remote workbench/bash, and anything unrecognised waits. A Session's call shows the
same permission card as its PermissionRequest hook (`PendingPrompt`, tool `Composio`, answered with
`POST /api/prompts/:id/answer` from the Mac or iPhone); a Workspace agent's shows as its approval card. "No", a timeout
(10 min, `SHEPHRD_COMPOSIO_APPROVAL_S`) or a dropped connection answers the agent with an error result
(`Not sent: …`), and nothing reaches Composio. Batched tool calls are refused.

## Agent tools (MCP servers and skills for orchestrators)

Which MCP servers and skills each harness gives an orchestrator (the Workspace agent and Sessions), a per-Workspace
policy over them, and what each running agent actually has. Wire types: `packages/shared/src/capabilities.ts`. Swift
mirrors: `mac/Sources/Shephrd/Models/Capabilities.swift` (also compiled into the iOS app). Code: `server/src/capabilities/`.

**Names only.** Nothing on these routes or the event carries an env value, a header, a URL query string or an argument:
the inventory reads each harness's config for names, scope, transport and a stdio command's basename (`npx`, `uvx`), and
nothing else. An MCP server whose config holds env vars, headers or a query string is marked sensitive
(`holds-secrets`), and its values are never read into Shephrd. Shephrd never edits a harness's own config files.

**Types:**

- `CapabilityHarness`: `claude` | `codex` | `devin`. `CapabilityScope`: `user` | `project` | `plugin` | `shephrd` | `composio`.
  `McpTransport`: `stdio` | `http` | `sse` | `unknown`.
- `CapabilityInventory` `{mcps, skills, errors, builtAt}`: what every harness is configured with on this machine.
  - `McpInventoryEntry` `{name, harnesses, sensitive, sensitiveReasons}`: one MCP server by the name its config spells
    (`figma`, `linear-server`, `plugin:shephrd:shephrd`). `harnesses` maps each harness that lists it to
    `McpHarnessEntry` `{present, enabled, scope, transport, command}` (`enabled`: not switched off in that harness's own
    config; `command`: stdio only, the basename, else null).
  - `sensitiveReasons` (`SensitiveReason[]`, empty when not sensitive): `private-data` (reads the screen, mail, meetings
    or private notes, or drives the computer), `external-write` (writes to an outside service), `holds-secrets`.
  - `SkillInventoryEntry` `{name, harnesses}`: a skill's folder name (`fleet-task`, or `plugin:skill`), with where each
    harness finds it (`{claude: 'user', devin: 'user'}`).
  - `errors`: harness configs that couldn't be read or parsed, in words, never with file contents.
- `WorkspaceCapabilityPolicy` `{mcp: {deny, optIn}, skills: {deny}}`. The default, all empty, is "inherit": every
  orchestrator gets what its harness loads anyway, except that **sensitive MCP servers are off for Sessions until named
  in `optIn`**. `deny` names are hidden from every orchestrator in the Workspace (its Workspace agent and Sessions).
  A denied skill is hidden, not blocked: its files stay readable, so clients say "hidden".
- `WorkspaceCapabilities` `{workspaceId, policy, inventory}`.
- `AgentCapabilities` `{paneId, workspaceId, harness, mcps, skills, pluginErrors, observedAt, source}`: what one agent
  has. `paneId` is the Session's lead pane, or `workspace-agent:<workspaceId>`. `harness` may also be `opencode`.
  `source: 'live'` is what the agent itself reported (the Workspace agent's `init` and `mcpServerStatus()`); `config` is
  what Shephrd resolved at launch from the inventory and the policy.
  - `AgentMcp` `{name, status, scope, sensitive?}`, `status` one of `connected` | `failed` | `needs-auth` | `pending` |
    `denied` | `configured`. `sensitive: true` on a `denied` one means it is off because the Workspace hasn't opted in,
    rather than named in `deny`. `scope` `claudeai` (live only) is a claude.ai connector from the user's Claude account:
    Claude Code lists every one, so a `needs-auth` one was most likely never connected, and clients show it as "not
    connected" rather than as a problem. The Workspace agent's list leaves out `plugin:shephrd:shephrd`: it always
    denies it as a duplicate of its in-process `shephrd` server.
  - `AgentSkill` `{name, scope, enabled}`: `enabled: false` when the policy hides it.
- `SkillLinkStatus` `{linked, toLink, skipped, made}` with `SkillLinkEntry` `{name, target, source}` (`target`
  `~/.agents/skills/<name>`, `source` `~/.claude/skills/<name>`): the one-time link of the user's Claude skills into
  `~/.agents/skills`, which Codex and Devin read.

**Routes** (localhost; writes need `X-Shephrd: 1` like every other write, and `server/src/http/guard.ts` is unchanged):

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/capabilities[?refresh=1]` | | `CapabilityInventory` over every harness, with each open Workspace's root as a project dir (cached on the config files' mtimes; rebuilt when they change, or on `refresh=1`) |
| GET | `/api/workspaces/:id/capabilities` | | `WorkspaceCapabilities` (the inventory with that Workspace's root as the project dir); 404 an unknown Workspace |
| PUT | `/api/workspaces/:id/capabilities` | `WorkspaceCapabilityPolicy` | `WorkspaceCapabilities`; 400 a malformed policy, 404 an unknown Workspace. Saved to `<dataDir>/capabilities.json` (mode 0600). Opting a sensitive server in or out is recorded in the audit log, `by` `user` from the Mac or `device:<id>` from a full-scope LAN device |
| GET | `/api/agents/:paneId/capabilities` | | `AgentCapabilities` (`paneId` may be `workspace-agent:<workspaceId>`): what the agent last reported, else a `source: 'config'` entry resolved now from the inventory and the policy (a Session's lead or a Workspace agent; an OpenCode lead gets an empty one). 404 an unknown agent or a Worker's pane |
| GET | `/api/capabilities/skills-link` | | `SkillLinkStatus`: the plan, what linking would add now and what it would skip |
| POST | `/api/capabilities/skills-link` | | `SkillLinkStatus`: makes the `toLink` symlinks and records them in Shephrd's manifest. Never overwrites: a name `~/.agents/skills` already has is skipped |
| DELETE | `/api/capabilities/skills-link` | | `SkillLinkStatus`: removes only the symlinks in Shephrd's manifest, and only while each still points where Shephrd pointed it |

SSE `capabilities` `{type: 'capabilities', agent: AgentCapabilities}` (`CapabilitiesEvent`): one agent's MCP servers
or skills changed. It replaces that agent's capabilities whole.

**Agents can't change their own policy.** `PUT /api/workspaces/:id/capabilities` and the skills-link writes are **not**
reachable through `/api/mcp` (the agent tools), so an agent can't grant itself an MCP server or a skill. On the LAN
listener the policy PUT and the skills-link writes need a `full`-scope token (see "Device scopes"); a `phone` token never
reaches them.

## Calls (a live voice call with a Workspace's agent)

Tap a project's standup card → a voice call with that Workspace's agent context: its Sessions, plans, PRs and
Needs-you cards. Provider: OpenAI Realtime (`gpt-realtime-2.1`, voice `marin`). Wire types: `Call*` in
`packages/shared/src/shephrd.ts` (Swift mirrors in `mac/Sources/Shephrd/Models/Wire.swift`). Code: `server/src/calls/`.
All five routes are on the phone's LAN allowlist; `guard.ts` is unchanged.

**The key**: `OPENAI_API_KEY` in the server's env, else in **`~/.shephrd/.env`** (`<dataDir>/.env` or `SHEPHRD_ENV_FILE`,
read on every call, so a key saved with `request_secret` works without a restart). It is only ever sent to OpenAI in an
`Authorization` header. The device never gets it: `POST /api/calls` mints a short-lived client secret (`ek_…`,
`POST https://api.openai.com/v1/realtime/client_secrets`, `expires_after` 600 s) for that call only. No route, log line,
event or error carries the key (it is registered with `redact.ts` on first use, and provider errors are scrubbed).

**The secret carries the whole session** (the device sends no `session.update`): the instructions (how to talk on a call,
the confirm rule, and a snapshot of the Workspace's standup facts, Needs-you cards with their ids and the Sessions, so
the first answer needs no tool call), the five tools, voice `marin`, PCM16 24 kHz in and out, `semantic_vad` turn
detection and `gpt-4o-mini-transcribe` input transcription (so the user's transcript lines arrive).

| Method | Path | Body | Returns |
|---|---|---|---|
| POST | `/api/calls` | `CallStartRequest` `{workspaceId, topic?}` | 201 `CallSession` (with `clientSecret`, `url` = `wss://api.openai.com/v1/realtime?model=gpt-realtime-2.1`, `expiresAt`, `maxDurationSec` 1800, `rail`); `CallError` 503 `no-key`, 502 `provider-error`, 404 `not-found`, 429 `budget` |
| GET | `/api/calls/:id` | | `CallSession` without `clientSecret` (it is never stored); 404 `not-found` |
| POST | `/api/calls/:id/tool` | `CallToolRequest` `{callId, name, arguments}` (the model's arguments JSON text as sent) | 200 `CallToolResult` `{output, action?}`, even when the tool failed or refused (the device sends `output` back as `function_call_output`); 404 unknown call, 410 `expired` (ended, or past the cap + 1 min) |
| POST | `/api/calls/:id/resume` | `CallResumeRequest` `{transcript}` (the call so far) | 200 `CallSession` for the same call (same `id`, `startedAt`, cap) with a fresh `clientSecret`, `expiresAt` and `rail`; 404 unknown call, 410 `expired` (ended, or past the cap), 503 `no-key`, 502 `provider-error` |
| POST | `/api/calls/:id/end` | `CallEndRequest` `{transcript, reason?}` | `CallEndResult` `{ended: true, summaryPosted}`; a second end is a no-op (`summaryPosted: false`) |

`topic` (optional, at most 300 characters, one line) is what the user called about, e.g. a Needs-you card's title from
the iPhone notification's "Call about this": the instructions gain a "Why they called" section ("The user called about:
…. Start there"), so the agent opens on it.

**Daily spend cap**: each call's cost is estimated as its length (at most the 30-min cap) × $0.08/min
(`CALL_USD_PER_MIN` in `server/src/calls/spend.ts`; no token counts reach the server, the audio flows device ↔ OpenAI).
Today's total is the finished calls of the server's local day plus every open call so far. Once it reaches
`SHEPHRD_CALL_DAILY_CAP_USD` (server env, else `~/.shephrd/.env`; default 5, read per start), `POST /api/calls` answers
429 `{error: "budget", message: "Today's call budget is used up (about $5.02 of $5.00). It resets at midnight; raise
SHEPHRD_CALL_DAILY_CAP_USD in ~/.shephrd/.env to allow more."}` before minting anything. The total is in memory: a server
restart resets today's spend (a soft guard, not a bill). The Mac and the iPhone show the message as is.

`rail` is the call screen's "On this call": `needsYou` (the Workspace's open Needs-you cards: `id`, `title`, `detail`)
and `prs` (its open PRs, `StandupPr`). `action` on a tool result is what the rail adds with ✓ / ✗ (`CallAction`).

**Tools** (run on the server, through the Workspace agent's own code paths):

- `project_state` — fresh Sessions, Needs-you cards (ids and choices), open PRs and the standup facts. Read-only.
- `read_session {session, messages?}` — a Session's recent conversation (`readAgentText`), 5–60 messages. Read-only.
- `send_to_session {session, message, confirmed}` — typed into its Lead as `[from the Workspace agent]` (`sendToSession`);
  returns at once.
- `answer_card {card, choice?, decision?, note?, confirmed}` — only what a paired phone may already do: a hook-held prompt
  (`prompt:<id>`, as `/prompts/:id/answer`; "always allow" refused), a delivered outcome (`outcome:<id>`, as
  `/attention/outcome`), or a chat decision (`ask:<id>`, as the chat reply `Re: <question> (approval ask:<id>) — <choice>`).
  PR merges, pasted keys, the Workspace agent's own approvals and screen-parsed prompts stay on the screen.
- `ask_workspace_agent {request, confirmed}` — a message into the Workspace agent chat (`(From my voice call) …`) for
  anything long or complex: new Sessions, research, merges, closing.

Every write needs `confirmed: true`; without it nothing happens and the model is told to read the action back and wait
for a spoken yes. `merge_pr` and `close_session` are not tools on a call. A session is matched by id, Lead pane, branch,
request id or name (`findSession`), then by a name that contains the spoken words when exactly one does.

**Hold and reconnect** (the iPhone, #115): an interruption (a phone call via CallKit's hold, Siri, an alarm) holds the
call on the device: no mic, no playback, nothing sent, so the realtime session sits idle and the timer and the cap keep
counting; nothing reaches the server. A dropped socket (a network change) calls `POST /api/calls/:id/resume` with the
transcript so far: the server mints a new secret for a new realtime session whose instructions carry the call's topic
(without "start there") and "The call so far" (the most recent lines, about 6000 characters, plus the actions already
taken, so the model neither greets again nor redoes a write), and the same tools. A resume isn't a new call for the
daily cap (no `budget` refusal), but its minutes count: the call's cost runs from its first start to its end. The
device tries once, retries once after a short backoff, then ends the call with a plain line. One
`[calls] call_… resumed after a dropped connection (2m10s in)` line per resume; the secret is never logged.

**Ending**: the summary (duration, how it ended, the estimated cost ("Estimated cost: $0.34."), what was done, the user's last lines, the last thing said; no model
call) is posted into the Workspace agent chat so the text agent knows what was decided. A call with nothing said or
done posts none. Calls live in memory, capped at 30 min; one usage line per call is logged
(`[calls] call_… ended (user) after 4m12s · 3 tool calls · 1 action · workspace w1 · gpt-realtime-2.1 · ~$0.34`), and a call
nobody ended is dropped 30 min after its cap with an `abandoned` line.

## Phone access (LAN)

Off by default. When the user turns it on (Mac app → Settings → Phone, or `SHEPHRD_LAN=1`), the server opens a **second
listener** on the Mac's LAN IPv4 address (en0's private address, or `SHEPHRD_LAN_HOST`; never `0.0.0.0` or loopback), port
`SHEPHRD_LAN_PORT` (default 4849; 3000 and the API port are refused). The localhost listener above and its guard
(`server/src/http/guard.ts`) are unchanged: the LAN listener does not go through that guard, it has its own, stricter one
(`server/src/lan/app.ts`). Wire types: `packages/shared/src/lan.ts`. Code: `server/src/lan/`. Client: `mobile/`.

**On a remote box** (Linux, reached over Tailscale) the same listener binds the box's Tailscale address instead
(`detectBindHost`, in this order): `SHEPHRD_REMOTE_HOST` exactly (any address of the machine, even outside RFC 1918;
nothing if it isn't one), then `SHEPHRD_LAN_HOST`, then with `SHEPHRD_REMOTE=1` the 100.64.0.0/10 address on
`tailscale0` (or a macOS `utun*`), then en0 / the first private address as above, and only when there is no private
address at all, the Tailscale one. A Mac on Wi-Fi with Tailscale installed still binds en0. `SHEPHRD_REMOTE_HOSTNAMES`
(comma-separated, e.g. the MagicDNS name) also pass the `Host` check; `LanStatus.remote` reports both. On Tailscale, a `phone` pairing link names the first `*.ts.net` name listed there instead of the IP: iOS App Transport Security refuses a self-signed certificate on a bare 100.x address (TLS error -1200), and the iPhone app only has an ATS exception for `ts.net`. So a Mac reached over Tailscale sets `SHEPHRD_REMOTE=1` and `SHEPHRD_REMOTE_HOSTNAMES=<name>.<tailnet>.ts.net`.

**TLS.** The listener serves HTTPS with a self-signed RSA-2048 certificate made once with `openssl` from PATH
(`<dataDir>/lan/{key,cert}.pem`, key 0600). The pairing link carries its SHA-256 (`fp`), and the phone accepts that
certificate and nothing else (pinning; no CA, no hostname check). If `openssl` fails the listener falls back to plain HTTP
and reports `tls: false`.

**Every request on the LAN listener**, in order:

1. `Host` must be the bound LAN IP, or a name in `SHEPHRD_REMOTE_HOSTNAMES` (case-insensitive) (else 403); any `Origin` header → 403; `OPTIONS` → 403 (no CORS, ever).
2. `POST /lan/pair` is the only route without a token (below).
3. Everything else, GETs included, needs `Authorization: Bearer <token>` → else **401** with `WWW-Authenticate: Bearer`,
   before any routing.
4. The token's **scope** decides what it reaches (see "Device scopes" below). A `phone` token (every token paired from
   the Mac's Settings → Phone) reaches only these (the same router instance as localhost); anything else → **404**.
   Matching is exact and case-sensitive (Express itself routes case-insensitively, so the allowlist must not):

| Method | Path | Same as on localhost |
|---|---|---|
| GET | `/api/state` | `FleetState` |
| GET | `/api/events` | SSE (all event types, read-only) |
| GET | `/api/workspaces/:id/agent` | Workspace agent state + chat |
| POST | `/api/workspaces/:id/agent/messages` `{text, attachments?}` | Message to the Workspace agent, with images uploaded first |
| POST | `/api/workspaces/:id/agent/interrupt` | The iPhone chat's Stop: ends that Workspace agent's current turn, as on localhost. No body is read. No other agent can be stopped from a phone, and the Workspace agent's `/approval` and `/tools*` are 404 over Wi-Fi. A server from before this route answers 404 `not available over Wi-Fi`, which the app turns into "update Shephrd" |
| POST | `/api/workspaces/:id/uploads` | An image for that message: raw bytes, png/jpeg/heic/webp, 15 MB, 30 a minute per device, stored cleaned under the data dir ("Chat attachments"); or UTF-8 `text/plain` under the same limits, stored as it is. Write-only: images are read back through `/api/media`, text is not served at all. |
| GET | `/api/supervisor` | The Supervisor's state + chat (Overview), as `GET /supervisor` |
| POST | `/api/supervisor/messages` `{text, attachments?, clientId?}` | Message to the Supervisor, as `POST /supervisor/messages` |
| POST | `/api/supervisor/uploads` | An image for that message, as `POST /supervisor/uploads` (same limits as the Workspace agent's: raw bytes, 15 MB, 30 a minute per device). Exactly these three Supervisor routes are phone-scope; `/supervisor/interrupt`, `/approval`, `/settings` and `/tools*` are 404 over Wi-Fi |
| GET | `/api/orchestrators/:id/plan` | `ProjectPlan` |
| GET | `/api/sessions/:id/chat` | A live Session's Lead chat (`SessionChat`), the iPhone's Session page |
| POST | `/api/sessions/:id/messages` `{text, attachments?}` | Message to that Session's Lead agent (a Session or Project tab only, never the Workspace agent's tab, a Worker or a raw pane) |
| GET | `/api/closed-sessions/:id/content` | A closed Session's transcript, read-only. Reopening it is not on the LAN: the phone asks the Workspace agent |
| GET | `/api/workspaces/:id/logo` | The Workspace's logo PNG (the row icon in the phone's Workspace list) |
| GET | `/api/artifacts?workspace=` | `Artifact[]` |
| GET | `/api/artifacts/:id` and `/api/artifacts/:id/<file>` | An artifact's page and files, under its CSP. The file part is plain segments only: no `.`/`..`, no dotfile, no encoded `.`, `/` or `\` (else 404 before the API). |
| GET | `/api/artifact-actions/:id` | An artifact's quick actions (`ArtifactActions`), as on localhost. Read-only. |
| POST | `/api/artifact-actions/:id` `{index, version}` | Runs one of the artifact's own quick actions by index (the body carries no text, so the phone can only replay what the artifact offers). |
| GET / POST | `/api/artifacts/:id/decision` | A plan artifact's decision state and its Approve / Request changes (`ArtifactDecisionRequest`), as on localhost; the phone's viewer calls it for the page's bridge. |
| GET | `/api/lan/me` | LAN only: `LanMe` `{deviceId, name, expiresAt, scope, push}` for the calling token. `expiresAt` is the lapse time as slid by this very request (see Tokens); clients must not predict expiry from a stored copy |
| POST | `/api/lan/push` `LanPushRequest` `{token?, environment?, muted?}` | LAN only, answered by the LAN app (never the API router), about the calling device only: its APNs device token (hex; `null` forgets it), which gateway it is for (`sandbox` / `production`), and its mute switch. Only the fields sent change. → `LanPush` `{registered, muted, configured}`; 400 on a malformed field. A token another pairing of the same phone had moves to this one. |
| DELETE | `/api/lan/me` | LAN only, answered by the LAN app (never the API router), about the calling device only: revokes the bearer token that made the request and answers `204`; any later request with it gets `401`. No id parameter, so a device can never revoke another. It is the one `DELETE` besides the note-idea one on `LAN_ALLOWLIST` (phone scope can call it); a full-scope call is written to the audit log like any full-scope write. The Mac's "Revoke and forget…" and the iPhone's Unpair call it before forgetting the server. |
| GET | `/api/workspaces/known` | `KnownWorkspaces` (repos that could be reopened) |
| POST | `/api/workspaces` `{root}` or `{repoUrl, parentDir}` | Opens a Workspace on an existing git repo under home (checks above; never creates one), or first clones a URL into a new folder under home. A phone-scope device's URL clone is always anonymous (never the Mac's `gh` login, so public repos only over HTTPS); a full-scope device's `github.com` HTTPS clone uses the login, as on the Mac |
| GET | `/api/workspaces/:id/attention` | "Needs you" for one Workspace: `AttentionItem[]` (404 for an unknown id). Live through the SSE `attention` event. Its general Dismiss (`/api/attention/dismiss`) and raw keys to a pane are not on the LAN; a stuck agent's screen prompt is answered by id with `/api/screen-prompts/:id/answer`; Merge, the live PR status, Fix conflicts / Fix checks, and dismissing a merged or closed PR's card are (below); a hook-held prompt is answered with `/api/prompts/:id/answer`. |
| GET | `/api/attention/summary` | The widgets' cross-Workspace summary (`AttentionSummary`, redacted titles only, ETag → 304): see `GET /attention/summary`. Read-only; a phone-scope token reaches it, a revoked device gets 401. |
| POST | `/api/attention/outcome` `{id, decision, note?}` | A decision on a delivered plan/ops/answer card (Approve / Request changes, Done / Retry, Got it), as on the Mac. Also Got it on a chat answer card (`outcome:<id>`, or `answers:<id>` for a folded burst). A decision card's quick reply is a plain message to the Workspace agent (above), not a new route. |
| POST | `/api/prompts/:id/answer` `PendingPromptAnswer` | Answers a Session's hook-held AskUserQuestion or permission prompt, by id, only while its hook is still waiting (409 otherwise), with option numbers or text. It sends no keys and reaches no other pane. The screen-typing routes (`/agents/:paneId/prompt*`, `/keys`) stay off the LAN. | |
| POST | `/api/screen-prompts/:id/answer` `ScreenPromptAnswer` | Answers the terminal prompt a stuck agent is waiting on, by its card's prompt id (`ScreenPrompt.id`), only while that exact prompt is still on its screen (409 otherwise): an option index or text. The server types that prompt's own answer into that prompt's pane and nothing else; raw keys (`/agents/:paneId/keys`) and the pane-addressed `/agents/:paneId/prompt/answer` stay off the LAN. | |
| POST | `/api/secrets/:id/answer` `SecretAnswer` | Saves (or cancels) an agent's `request_secret`, by id, only while it is open (409 otherwise), into the file the request already names: the body has no path. The reply never carries the value. | |
| POST | `/api/attention/merge` `{id, url}` | A card's Merge, after the phone's explicit confirm tap: the same route and checks as the Mac's (above). The phone always sends `url`, so only the PR its confirm named can merge, and only when it is open, not a draft, without conflicts and not failing checks. |
| GET | `/api/attention/pr-status?id=` | A card with a PR came into view: the same route as the Mac's (above). Read-only; at most one `gh pr view` per PR every 15 s; only a PR in the Workspace's repo. |
| GET | `/api/workspaces/:id/pull-requests` | The Pull requests list (above): read-only, from the same cache. |
| GET | `/api/workspaces/:id/pull-requests/:number`, `/api/workspaces/:id/pull-requests/:number/diff` | The PR viewer's reads ("PR viewer" above), read-only; only a PR of the Workspace's repo; the number is digits only. The viewer's writes (comments, reviews, resolve, merge) are not on the allowlist. |
| GET | `/api/workspaces/:id/todos` | The Workspace's combined todo list (above): read-only, from the same cache. |
| POST | `/api/attention/fix` `{id, problem}` | "Fix conflicts" / "Fix checks": the same route as the Mac's. Only the card's own Session, only a fixed message naming its PR; a closed one is reopened to receive it. Nothing merges or discards. |
| POST | `/api/attention/pr-dismiss` `{id}` | Dismiss a "Closed" card (or a "✓ Merged" one from an older server). A `system:` card (NoMac low credit) also works. Any other card is refused: the general Dismiss stays on the Mac. |
| POST | `/api/attention/snooze` `{id, until}` | Snooze a card, as on the Mac (the phone's Snooze menu and swipe action). Reversible: it comes back on its own. |
| POST | `/api/attention/unsnooze` `{id}` | Bring a snoozed card back now, as on the Mac. |
| GET | `/api/workspaces/:id/attention/snoozed` | The snoozed cards for the "Snoozed (n)" row. |
| GET | `/api/workspaces/:id/attention/cleared` | The cards that cleared themselves, for the "Cleared (n)" row. Read-only. |
| GET | `/api/workspaces/:id/attention/recovering` | The cards an agent is fixing, for the "Agents fixing (n)" row. Read-only. |
| GET | `/api/media?path=` | A local image or video, under the same rule as on localhost (data dir, `/tmp/claude-*`, or an image under the worktree and screenshot roots). Read-only. |
| GET | `/api/standups[?workspaceId=]` | The projects' standups (`Standup[]`, one per Workspace, the Overview page). Read-only; live through the SSE `standups` event. |
| GET | `/api/slack-summary` | The Overview's Slack card (`SlackSummary`, see "Slack summary"). Read-only. |
| POST | `/api/slack-summary/refresh` | Reads Slack again for that card (at most once a minute; Composio's Slack read tools only). Nothing is posted, reacted to or marked read in Slack. |
| POST | `/api/slack-summary/items/:id/work` | The card's "Work on it" (long-press): a ledger request and a message to that Workspace's agent, as `/api/workspaces/:id/agent/messages` would. Nothing touches Slack. |
| POST | `/api/slack-summary/items/:id/dismiss` | The card's Dismiss: hides an item for good. Nothing touches Slack. |
| GET | `/api/server` | `ServerInfo`: which server this is (`id` stable across restarts and IP changes; `hostId` hashes /etc/machine-id; `hostWarning` is set when another Shephrd server runs on this host, found through `/tmp/shephrd-servers/<id>.json` entries of live pids, and `shephrd pair` prints it: a warning, never a refusal). Read-only. |
| GET | `/api/machines` | `MachineList`: this server, paired devices, cloud boxes and NoMac ("Machines" above). Read-only; revoking a device stays on the Mac. |
| GET/PUT | `/api/settings` | `HarnessSettings`: the primary harness — what a new agent starts on when the caller doesn't pick one ("The primary harness" above). PUT takes either field alone. Picking one changes what a later start launches; it starts nothing itself. |
| GET/PUT | `/api/settings/phone` | `PhoneSettings`: the phone's Settings page ("Phone settings" above). Read: harness, model, Instabox switch and caps, with keys, tokens and Instabox Secrets only as set / not set. Write: those choices only, every value validated, unknown fields refused. No endpoint URL, token, Secret or Instabox sign-in: `/api/orchestrator/*` and `/api/instabox*` are not on the LAN. |
| GET | `/api/composio` | Composio's connected apps (`ComposioStatus`), read-only: no key. |
| GET | `/api/composio/toolkits` | Composio's catalog, searched (`ComposioToolkitPage`). Read-only. |
| POST | `/api/composio/connect` | A sign-in link for one app (`{redirectUrl}`), which the phone opens in Safari. It changes nothing until the user signs in on Composio's page. Disconnecting, the key and the switches stay on the Mac. |
| GET | `/api/capabilities`, `/api/workspaces/:id/capabilities`, `/api/agents/:paneId/capabilities`, `/api/capabilities/skills-link` | Agent tools, read-only (see "Agent tools"): names only. Changing a policy and linking or unlinking skills need a `full`-scope token or the Mac. |
| GET | `/api/workspaces/:id/composer-skills` | The composer's `/` list (see "Composer skills"). |
| GET | `/api/skills`, `/api/workspaces/:id/skills` | Skills, read-only (see "Skills"): the registry overview and a Workspace's project skills. Every skills write is 404 for a phone token. |
| POST | `/api/calls` `CallStartRequest` | Starts a voice call with a Workspace's agent ("Voice calls" above). |
| GET | `/api/calls/:id` | The call (`CallSession`, never its client secret). |
| POST | `/api/calls/:id/tool` `CallToolRequest` | Runs one of the call's tools for the model, as above. |
| POST | `/api/calls/:id/resume` `CallResumeRequest` | Resumes the same call after a dropped socket (a fresh client secret). |
| POST | `/api/calls/:id/end` `CallEndRequest` | Ends the call and posts its summary. |
| GET | `/api/ideas` | Every idea (`Idea[]`, see "Ideas"). |
| POST | `/api/ideas` `NewIdeaRequest` | Starts an idea from a description. |
| POST | `/api/ideas/uploads` | An image for a new idea's description: the same limits as a Workspace's uploads. |
| GET | `/api/ideas/:id` | One idea. |
| POST | `/api/ideas/notes` `NewIdeaNoteRequest` | Jots a note idea (no folder, no agent). |
| PATCH | `/api/ideas/:id` | Edits a note idea, as on localhost. |
| DELETE | `/api/ideas/:id` | Deletes a note idea (never a folder), as on localhost. |
| POST | `/api/ideas/:id/start` | Starts a note idea's planning agent. |
| GET | `/api/ideas/:id/files/<path>` | An image or Markdown file in the idea folder, under the same rules as on localhost. Read-only. |
| POST | `/api/ideas/:id/agent` | Starts (or restarts) the idea's planning agent, as on localhost. |
| GET | `/api/ideas/:id/chat` | The idea's planning-agent chat. |
| POST | `/api/ideas/:id/messages` | A message to the idea's planning agent. |
| GET | `/api/attention/ideas` | The open idea cards (`AttentionItem[]`). |
| GET | `/api/system/load` | `SystemLoad` (the load guard's reading, the Overview's banner). Read-only. |
| GET | `/api/attention/system` | The open `system` cards. Read-only. |
| POST | `/api/ideas/:id/answer` `{item, choice, note?}` | An action on an idea checklist item (start, retry, rerun, …), as on localhost. |
| POST | `/api/ideas/:id/pipeline` | Starts the idea checklist's next item. |
| POST | `/api/ideas/:id/rename` | Renames an idea. |
| POST | `/api/ideas/:id/suggest-name` | A suggested name for the idea; saves nothing. |
| POST | `/api/ideas/:id/archive` | Archives an idea (or brings it back), as on localhost. |
| GET | `/api/ideas/:id/graduate` | `GraduateIdeaPreview`: where the idea would move and why it can't yet. Read-only. |
| POST | `/api/ideas/:id/graduate` | Graduates the idea into a Workspace, as on localhost. |

The writes are a message to the Workspace agent, stopping its current turn, an image for a message (one new file under the data dir, nothing else), a message to a Session's Lead agent (approved by the user for the
todo list's Session page; scoped to a Session or Project tab's Lead pane), opening a Workspace on a repo that already
exists under the Mac user's home, a decision on a delivered outcome (which passes the user's note to its Session, as a
chat message would), an answer to a Session's hook-held prompt (by id, while it waits; never keys), a card's confirmed
Merge (that card's own PR, gated as on the Mac), and the calling device's own push settings. Not on the LAN: closing,
dismissing, merging anything but a card's PR (no `merge_pr`, no PR by number or URL alone), discarding, spawning
or reopening Sessions, typing into any other pane (`/agents/:paneId/*`, `/orchestrators/:id/message`), stopping any agent but the Workspace agent, keys, approvals, the
playbook, the PA, MCP routes (publishing artifacts included), and every `/api/lan` management route below (for a
phone token; a full-scope token reaches these, see "Device scopes").

**Pairing.** `POST /lan/pair` `LanPairRequest` `{code, deviceName}` → `LanPairResponse` `{token, deviceId, expiresAt, scope, server}`
(the device gets the scope its code was opened with; `server` is the `ServerInfo` of `GET /api/server`); a
wrong, used or expired code → 401; more than 5 attempts per minute from one address, or 20 overall → 429 with
`Retry-After: 60`. The code is 10 Crockford base32 characters (50 bits; case, dashes and spaces ignored, O→0, I/L→1),
single use, valid 5 minutes, one at a time, and burnt after 10 wrong guesses. It is compared by SHA-256 in constant time.

**Tokens.** `<deviceId>.<secret>` (16 hex `.` 43 base64url). The server stores only SHA-256(secret) (`lan_devices` in
`shephrd.db`) and compares in constant time. A token is a **sliding pairing**: it lapses after 90 days without use (`SHEPHRD_LAN_TOKEN_DAYS` changes the window, both scopes alike), and every request that gets through moves `expires_at` out to 90 days from now. The write happens only when it would move the date by an hour or more, so a polling device writes about once an hour. The slide runs after the existing checks inside `LanDevices.verify`, so a revoked or lapsed token is never extended or revived (it needs a new pairing code, a new row), and `http/guard.ts` is unchanged. `LanPairResponse.expiresAt` and `LanDevice.expiresAt` are therefore "lapses at this time if unused", not a deadline. Rows revoked or lapsed 30 days ago are deleted (at start and daily), so `devices[]` below doesn't collect dead rows. Revoking is final and also ends the device's open event stream.

**Device scopes.** Every device has a `scope` (`LanScope`, column `lan_devices.scope`; devices paired before scopes read
as `phone`):

- `phone`: the allowlist above, unchanged.
- `full`: for a Mac driving a remote server. Every `/api` route, **including the `/api/lan` management routes below**
  (served on the LAN to full-scope devices only, so a remote Mac can pair a phone or revoke a device), except a denylist →
  **403**: any write to `/api/lan` itself (`PUT /api/lan` turns the listener off; a remote caller must not switch off its
  own access, and any later settings route there starts out denied). The denylist matches case-insensitively, decoded,
  with repeated and trailing slashes ignored. Anything outside `/api` → 404. Host, Origin, preflight and bearer checks are
  the same as for a phone; the CSRF defence is the refused `Origin` plus the bearer token (no `X-Shephrd` on the LAN).
- A full-scope code can only be opened from localhost (a shell on the box) or by an already-paired full-scope device
  (the Mac app's Settings → Phone → Pair a Mac, for another Mac).
- A Mac in client-only mode (no local server; onboarding's "Connect to a server", `mac/Sources/Shephrd/Store/MacMode.swift`)
  is an ordinary `full` device: no other scope or route exists for it.
- **Audit log.** Every full-scope request that is not GET/HEAD (refused ones included) is appended, before it runs, to
  `<dataDir>/remote-audit.jsonl` (0600), one JSON object per line: `{at (ISO time), deviceId, name, method, path}`. Never
  the body, the query string or the token. If the line can't be written, the request is refused with 503.

Management, on the **localhost** listener (behind the guard; writes need `X-Shephrd: 1`), and on the LAN listener for
full-scope devices only (minus `PUT /api/lan`, see "Device scopes"):

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/lan` | | `LanStatus`: `enabled`, `listening`, `url`, `host`, `port`, `tls`, `fingerprint`, `error`, `pairing` (`{code, expiresAt, link, scope}` or null), `devices[]` (`LanDevice` with `scope`, and `needsRepairAt` when the listener's address or certificate changed after the phone paired; newest first, revoked and lapsed included until the 30-day sweep deletes them), `allowlist[]` (the phone scope's), `remote` (`LanRemote` `{host, hostnames}`: the bound address when it came from `SHEPHRD_REMOTE_HOST` or Tailscale, else null; the `SHEPHRD_REMOTE_HOSTNAMES`) |
| PUT | `/api/lan` | `{enabled}` | `LanStatus`. Persisted in `<dataDir>/lan/settings.json`; turning it off closes every LAN connection. |
| POST | `/api/lan/pairing` | `LanPairingRequest` `{scope?: 'phone'\|'full'}` (default `phone`; anything else → 400) | `LanStatus` with a fresh `pairing` of that scope (the old code stops working). 409 while not listening. `link`, the QR code's content, follows the scope: `shephrd-mobile://pair?url=<https://ip:port>&code=<code>&fp=<sha-256 hex>&name=<server name>&sid=<ServerInfo.id>` for `phone` (the iPhone app), `shephrd://pair?…` with the same parameters for `full` (the Mac app). `fp` is absent without TLS; `name` is `ServerInfo.name`, spaces as `%20`; `sid` is `ServerInfo.id`: a phone that already holds that server updates its entry in place (it matches on the id the pairing answers with), so "Re-pair phones" never adds a second entry. Built in `server/src/lan/link.ts`. |
| DELETE | `/api/lan/pairing` | | `LanStatus`; cancels the open code. |
| POST | `/api/lan/devices/:id/revoke` | | `LanStatus`; 404 for an unknown device. Revoking also ends that device's open responses (`LanApp.endDevice`), so a full-scope device revoking **itself** over the LAN gets `200` with an empty body (the response it is waiting on is one of them); its next request gets 401. |

**Headless pairing** (a shell on the box, no Mac at hand): `npm run pair -- [--scope phone|full] [--name X]`, or
`shephrd pair …` with `scripts/shephrd` linked onto PATH. It calls `POST /api/lan/pairing {scope}` on
`127.0.0.1:$SHEPHRD_PORT` (default 4848) with `X-Shephrd: 1`, then prints a terminal QR code (`qrcode-terminal`), the
link and the code. `--scope phone` (default) prints the `shephrd-mobile://pair` link, `--scope full` the `shephrd://pair`
one; `--name` replaces the link's `name` (nothing else). `--json` prints `{link, code, expiresAt, scope}` instead.
Exits 1 with what to do when the server isn't running or the LAN listener is off (409). Code: `scripts/pair.ts`.
Without the `--` (`npm run pair --scope full`) npm keeps the flags as its own config; the script reads them back from
`npm_config_*`, so that form gives a Mac code too.

**Risks (POC).** Anyone holding a valid token can read every Workspace's state and transcripts and message the Workspace
agent, which can start Sessions that run with bypassed permissions. It can squash-merge a PR that a Needs-you card
shows, when that PR is mergeable (the phone asks for a second tap; the server can't tell a tap from a script). It can also open a Workspace on any git repo inside
the Mac user's home, which starts that Workspace's agent there. So treat a paired phone like the Mac's keyboard: revoke
a lost phone from the Mac. The token lives in the iPhone Keychain (this device only). TLS with pinning protects it on the
Wi-Fi; on the `tls: false` fallback, anyone on the network can sniff the token, so use that only on a network you trust.
The address is read when the listener starts, so after the Mac's IP changes, toggle phone access off and on (and pair
again: the link holds the address). macOS asks once whether node may accept incoming connections (Application Firewall).

## Supervisor (wire shapes)

Types in `packages/shared/src/supervisor.ts`; the routes are below. All sit on the same localhost router as
the Workspace agent's: loopback `Host`, `X-Shephrd: 1` on every write (no header → 403), own `Origin` only (`http/guard.ts`, unchanged).
**Needs-you cards.** The Supervisor's `ask_decision` / `answer_question` (supervisor/tools-cards.ts) are cards in the
pseudo-workspace `supervisor`: `GET /workspaces/supervisor/attention` (also on the LAN, the existing `:id` route) and SSE
`attention` `{workspaceId: "supervisor", items}`. Its `snoozed`, `cleared` and `recovering` feeds answer for `supervisor` too
(`/workspaces/supervisor/attention/snoozed` and so on, usually empty; workspace-agent/routes.ts `attentionFeedId`). The user's
pick is an ordinary `POST /supervisor/messages` of `Re: <question> (approval ask:<id>) — <choice>`; the server resolves the card
as it delivers the message to the Supervisor. No new route, no new LAN entry.

`GET /supervisor` → `SupervisorResponse`: `{agent, paneId: "agent:supervisor", content, state, settings}`, the Workspace
agent's `GET /workspaces/:id/agent` shape (`content` pages the same way) plus `SupervisorState` (`turnsToday`,
`dayStartedAt`, `unanswered` per workspace id, `lastTurnAt`) and `SupervisorSettings` (`mode`: `on` | `read-only` | `off`;
`caps`: `perTurn` 5, `perWorkspacePerHour` 6, `unansweredPerWorkspace` 1, `turnsPerDay` 60 by default). Live: SSE
`supervisor` `{agent, state}` for status, and `messages` for pane `agent:supervisor` for the chat. `SUPERVISOR_ID`
(`supervisor`) is the pseudo-workspace id its Needs-you cards group under. `PhoneSettings.supervisorWrites` (default
true) mirrors `SupervisorSettings.phoneWrites`, which only the Mac sets (`PUT /supervisor/settings`). The caps are enforced server-side (`supervisor/limits.ts`): a tool over a cap refuses with the reason, audited as `refused`; `SupervisorState.unanswered` counts instructions still awaiting a reply. `ChatNotice.kind` gains `supervisor`.

### Supervisor routes

The Supervisor is headless (no herdr tab, no repo) and runs in `<dataDir>/supervisor` on its own harness setting
(`<dataDir>/supervisor-harness.json`, `GET/PUT /supervisor/harness`; default Claude SDK on `claude-fable-5-2`, or acpx for Codex/Devin;
eve is not offered), no longer the orchestrator's. Its state is in
`supervisor_sessions` / `supervisor_kv`, never `workspace_agents`, so it is not in `GET /workspaces/known`, the Standups or
a machine move. Every turn carries a `<shephrd-context>` block listing the ~12 most active Workspaces.

| Method | Path | What |
|---|---|---|
| GET | `/supervisor` | `SupervisorResponse` (above). `?limit=&before=` page `content` like `GET /workspaces/:id/agent`. |
| POST | `/supervisor/messages` `{text, attachments?, clientId?}` | The body of `POST /workspaces/:id/agent/messages`, `attachments` from `/supervisor/uploads`; answers `{ok, agent}` (or `{ok, duplicate: true, agent}` on a retry). Starts the agent on first use and resumes its harness session after a restart. 400 without `text` or attachments; 409 when `mode` is `off` or `turnsPerDay` is reached (the message is not counted or sent). |
| POST | `/supervisor/uploads` | Raw bytes with their `Content-Type` (image or `text/plain`), as `POST /workspaces/:id/uploads`: stored under `uploads/supervisor/`, answers `UploadedImage`. 415 / 413 / 429 as there. |
| POST | `/supervisor/interrupt` | Interrupts the running turn. `{ok: true}`. |
| POST | `/supervisor/approval` `{approvalId, key}` | Answers an approval the Supervisor asked (`agent.approval`), as `POST /workspaces/:id/agent/approval`. `{ok: true}`, 409 when no longer open. |
| GET | `/supervisor/harness` | `SupervisorHarnessStatus` `{driver: "sdk"\|"acpx", harness: "claude"\|"codex"\|"devin", model, defaultModel?}`. Default `{sdk, claude, "claude-fable-5-2"}`; on acpx `model` null = the harness's own default. Mac only (not on the phone's allowlist). |
| PUT | `/supervisor/harness` `SupervisorHarnessUpdate` `{driver?, harness?, model?}` | A PATCH like `PUT /orchestrator/harness`, without eve (400): absent untouched, `null` back to the default; `sdk` means Claude; switching harness without naming a model drops the old one. Answers the new `SupervisorHarnessStatus`, writes `supervisor-harness.json` (0600, atomic) and emits SSE `supervisor`. The running Supervisor moves at its next turn boundary (never mid-turn); a saved session on another driver or model is not resumed: it starts fresh with a transcript handoff. A model the SDK or endpoint rejects falls back to the endpoint's default model and sets `agent.warning` on `GET /supervisor` (the Supervisor never stays off); changing the setting retries the configured model. |
| GET | `/supervisor/settings` | `SupervisorSettings`. |
| PUT | `/supervisor/settings` `{mode?, caps?, phoneWrites?}` | A PATCH: `mode`, `phoneWrites` (boolean; default true: false makes a turn started from the phone read-only) and/or any of `caps` (whole numbers ≥ 0, ≤ 100000). Mac only: not on the phone's allowlist; the phone reads `phoneWrites` as `PhoneSettings.supervisorWrites`. Answers the new `SupervisorSettings`; 400 on anything else. `off` stops the running agent. Emits SSE `supervisor`. |
| GET | `/supervisor/tools` | The tool catalog (`{tools}`) for the acpx stdio bridge (`mcp-stdio.ts` with `SHEPHRD_TOOLS_PATH`). Not a client route. Read tools, write tools (below) and the Needs-you tools. |
| POST | `/supervisor/tools/call` `{name, arguments}` | One tool call for that bridge: `{result}`. 404 for an unknown tool. Same exposure as `/workspaces/:id/agent/tools/call`: loopback and `X-Shephrd` only. |
| GET | `/supervisor/audit` | The Supervisor's write audit, newest first (up to 100): `{id, at, who: "supervisor", what, target, outcome: ok\|refused\|error, detail}`. One row per write-tool call, including refusals (read-only, a declined clone, a failed path check). |

#### Supervisor write tools and instruction channel

Tools (`supervisor/tools-write.ts`): `create_workspace {root | fullName | repoUrl}` (an existing folder goes through the same `openWorkspaceRequest` / `checkRoot` as `POST /workspaces`; a GitHub repo clones into the code folder through the `POST /github/clone` job and opens; never creates a repo; a clone of a repo the user did not name in the turn waits for a yes/no approval card, answered at `POST /supervisor/approval`), `message_workspace_agent {id, text, requestId?}`, `recall`, `read_playbook` and `update_playbook` (global scope). Every write refuses in `read-only` mode and writes an audit row. `answer_question`, `ask_decision` and `add_reminder` are not in Supervisor scope: their Workspace-agent versions write cards, requests and reminders under a Workspace id.

`message_workspace_agent` reaches the Workspace agent as `[from the Supervisor] <text> (request <id>)` (`WorkspaceAgent.instruct`, a `later` system turn; chat chip `ChatNotice.kind: "supervisor"`). `POST /workspaces/:id/agent/messages` strips a leading `[from the Supervisor]` from the user's text, as does `WorkspaceAgent.send`, so only the tool produces it. When that turn ends the server forwards the agent's final text to the Supervisor as `[report] <Workspace> replied: … (request <id>)`. Correlation is one turn per input; on acpx, which batches inputs into one turn, it can be off by a turn.

Live: SSE `supervisor` `{agent, state}` and `messages` for pane `agent:supervisor`. Not on the phone allowlist yet.
## Where Sessions and Workers run (`Orchestrator.execution`)

Every Orchestrator in `/state` carries `execution?: ExecutionInfo`, the Session tab's indicator (Mac tab strip and header chip, iPhone Session list), drawn beside the harness mark:

```
ExecutionInfo { runner: 'local' | 'cloud'; box: string | null;            // where the Session itself runs
                workers: { cloud: number; local: number; boxes: string[] }; // its live task Workers, and their Instabox box ids
                localReason: string | null;                                // why a Worker is local (first one's `note`)
                nomac: NomacInfo | null }                                  // null: NoMac isn't signed in on this server
NomacInfo     { signedIn: true; active: boolean; machine: string | null; inBoxes: boolean }
SpawnedAgent += { runner: 'local' | 'cloud'; box?: string; note?: string } // from `shephrd_runner`, `shephrd_box`, `shephrd_runner_note`
```

The apps show "☁︎ Instabox · Workers ☁︎ ×2 · NoMac" (header) or "☁︎ ×2 · local ×1 · NoMac" (tab); the tooltip and VoiceOver label list the box ids, the cloud Mac's id and the local fallback reason. `nomac.active` is read from `nomac status` in the Workspace folder (cached 30 s, refreshed in the background); `inBoxes` is whether boxes get NoMac.

**NoMac.** A local Worker or Session uses the CLI and key on this machine (`~/.nomac/credentials.json` from Settings / `nomac login`, or `NOMAC_API_KEY`; `docs/nomac.md`). **Every box gets it automatically**, Session or Worker: at box start the server saves the key as the Instabox Secret `NOMAC_API_KEY` (`SHEPHRD_CLOUD_NOMAC_SECRET` renames it; allowed only on `nomac.app`; piped to `instabox secrets set` on stdin, re-saved only when the key changes, only a fingerprint remembered), attaches it to the box by name like `GH_TOKEN` (the box sees a placeholder that Instabox's egress proxy swaps on requests to that host, so `nomac` works with no login and the key is in no script, env, repo or log), and prework installs `@nomac/cli`. No key on this server → no Secret, and Swift/Xcode Workers stay local, where they use NoMac per `docs/nomac.md`.

**Skills in boxes.** At start every box (Session or Worker) gets the built-ins plus each registry skill that is enabled, `cloud: true`, reviewed at its current hash and not in `DENIED_SKILLS` (`skills/cloud-spec.ts`; quarantined or unreviewed skills never sync). Installed into `~/.claude/skills/<name>` and `~/.agents/skills/<name>` with a `.shephrd-pin` marker. Boxes start with a fresh home, so this happens at every start. NoMac installs nothing: it is an exec target and `nomac sync` carries the committed worktree.

## Agent instructions

Read-only views of what a Workspace's agents are told and can use, for the Mac header's ⋯ menu. Localhost only (the contents are repo files), never on the phone allowlist, no writes. Instruction files come from the Workspace's checkout only: a regular file whose real path stays inside the real root, a symlink out is skipped, and so are other checkouts inside it (`.claude/worktrees`, a folder with its own `.git`), at most 40 files and 64 KB each (`truncated`).

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/workspaces/:id/agent-instructions` | | `AgentInstructions`: `files` (the repo's AGENTS.md / CLAUDE.md, root first, then nested by path), `filesCapped` (there may be more: over 40, or the walk stopped at 4000 entries), `playbook` (`global`, `workspace` or null, `effective`: what `read_playbook` returns), `brief` (the fixed Session prompt: feature, bug, plan, ops, answer, and the footer). A Workspace with no folder: `hasRepo: false`, no files. 404 for an unknown Workspace |
| GET | `/api/workspaces/:id/agent-skills` | | `AgentSkillList`: exactly the skills the Workspace agent's Agent tools chip counts (its live report, else the config as the policy left it; hidden ones are left out) with `source` `project` / `user` (`~/.claude/skills`, where registry skills are linked) / `plugin` / `builtin` (no folder to read), plus the ones taught in chat (`taught`), each `{name, description, source, location}`, by name. `chipCount` is the chip's number (the entries that are not `taught`) |
| GET | `/api/workspaces/:id/agent-skills/:source/:name` | | `AgentSkillContent`: the SKILL.md (a taught skill's live version). Read only from the skill's own skills folder (repo `.claude/skills`, `~/.claude/skills`, a plugin's `skills/`), 64 KB, and only a regular file inside the skill's real folder. A `user` or `plugin` skill's folder may be a link to anywhere (the registry links its store there); a `project` skill's must stay inside the checkout. 404 for a builtin, an unknown source, name or Workspace |

## Composer skills

`GET /api/workspaces/:id/composer-skills` (also on the phone allowlist): the list behind the composer's `/` autocomplete, one light payload.
`ComposerSkills` `{skills, commands, version}` (`packages/shared/src/skills.ts`; Swift `Models/SlashSuggest.swift`, compiled into the iPhone app):
`skills` is `{name, description, source}` with `source` `project` | `user` | `plugin` | `taught` and `description` one line of at most 160 chars (empty
when the skill has none); `commands` is the built-in commands group (none yet); `version` changes whenever the list does. 404 for an unknown Workspace.
It is the Workspace agent's skill set from one place, `capabilities/skill-catalog.ts`: the inventory's Claude skills (the header "N skills" chip's
source: project, user, plugin) minus the Workspace's denied skills, plus the live taught skills (a taught skill hides a folder skill of the same name).
No body and no path ever leave the server. A SKILL.md is read only as a regular file inside its skill's real folder, and a project skill's folder must be
inside the checkout: a project skill linked out of the repo is listed with an empty `description` and never loads. A personal or plugin skill's folder may
be a link to anywhere. On the Mac, Return inserts a skill only after the arrow keys moved the highlight (Tab or a click always does); else the text sends
as typed. The iPhone inserts one only on a tap. The clients cache it per Workspace, read it again when a `/` is typed after 30 s, and drop it on a
`skills` or `capabilities` SSE event.

The same catalog gives the eve orchestrator its skills (docs/overview/STRUCTURE_EVE.md "Skills"): their name and one line in its per-turn context,
`skill_list` / `skill_get` for the bodies, and a user message that starts with `/skill-name [args]` loads that skill's body into the turn.

## Taught skills

Skills the user taught the Workspace agent in chat (`skill_save`, `skill_list`, `skill_get`, `skill_publish`), versioned in `shephrd.db`. A skill's first version is live at once; later versions are drafts until approved on a "Needs you" card (Approve / Reject) or here. The approval card is the server's: the agent's `ask_decision` cannot update or supersede it, a newer draft or a re-raise supersedes the older card, and only a pick on the card itself (or its full reply, "Approve skill <name> v<n>") publishes.

| Method | Path | Body | Returns |
|---|---|---|---|
| GET | `/api/workspaces/:id/taught-skills` | | `TaughtSkillSummary[]`: this Workspace's skills and the owner's · localhost and phone |
| GET | `/api/workspaces/:id/taught-skills/:name` | | `TaughtSkillDetail`: every version, newest first · localhost and phone · 404 for another Workspace's skill |
| POST | `/api/workspaces/:id/taught-skills/:name/versions/:version/approve` | | `TaughtSkillVersion`, now published; closes the card · localhost · 409 unless a draft · 404 for the owner's or another Workspace's skill |
| POST | `/api/workspaces/:id/taught-skills/:name/versions/:version/reject` | | `TaughtSkillVersion`, now rejected; the live version is untouched · localhost |

## Skills

Skills imported from skills.sh or GitHub into Shephrd's registry (`<dataDir>/skills/`), each Workspace's own project skills, and
how both reach every harness and cloud box. Types: `packages/shared/src/skills.ts` (Swift: `Models/Skills.swift`). Skill content and
skills.sh responses are untrusted: shapes are validated, sizes capped, nothing is executed, no file content is logged.

**Who may call what (D3).** Import, enable, update and copy work **only from the Mac on localhost**. A remote `full`-scope device
may only **disable** and **remove**. A `phone` token gets the two read-only GETs for a Workspace's skills. None of these is mounted
under `/api/mcp`: an agent can never import or enable a skill. Every skill needs a review of its current hash before it is enabled
(D7, no bypass for audited ones); `DENIED_SKILLS` always wins over `cloud`.

Routes marked "ticket Tn" are not built yet. The T2 routes answer `400` for bad input (repo, path, ref, a symlink, over the size limits (below), no
`SKILL.md`, a name that is not lowercase letters, digits and dashes), `404` for an unknown id, `409` when `reviewedHash` is not the current
hash (re-review), and `403` for a device that may not do it (or a write without `X-Shephrd`). A built-in skill (the `CLOUD_SKILLS` pins) is
listed with `source.kind: 'builtin'` and cannot be disabled, updated or removed. `import` also accepts a skills.sh id as `repo` (`owner/repo/skillId`).
`skillId` is looked up as `<skillId>/SKILL.md` or `<dir>/<skillId>/SKILL.md` in the pinned commit.

**Where an enabled skill goes.** A symlink `~/.claude/skills/<name>` and `~/.agents/skills/<name>` to its immutable store folder
(`<dataDir>/skills/store/<hash>/`); OpenCode reads both, Codex and Devin read `~/.agents/skills` (spike S1). `SHEPHRD_SKILLS_COPY=1` makes real
copies instead. Shephrd never overwrites or removes a name it did not make: the skill's `collision` says which path was skipped. Every
sync re-hashes the store folder against `reviewedHash`; a mismatch disables the skill (`collision` says so) and writes a `tamper-disabled`
audit line. Every change appends `{at, by, id, action, hash}` to `<dataDir>/skills-audit.jsonl` (0600; never file contents).

| Method | Path | Body | Returns · scope |
|---|---|---|---|
| GET | `/api/skills` | | `SkillsOverview` · localhost |
| GET | `/api/skills/catalog?q&limit` | | `CatalogResult`: skills.sh search behind an adapter; `stale` when served from cache · localhost (ticket T4, built) |
| GET | `/api/skills/catalog/:owner/:repo/:skillId` | | `CatalogDetail`: stars, first seen, the three audits · localhost (ticket T4, built) |
| POST | `/api/skills/import` | `SkillImportRequest` | `InstalledSkill` in `pending-review`: fetched into the content store, pinned to a commit SHA · localhost only. With `source: {workspaceId, name}` (T6) the Workspace's project skill is copied into the store as `source.kind: 'workspace'` (`ref` = the checkout's HEAD when the folder is tracked, `''` when not; a symlink anywhere in it → 400; same limits as a fetch) and still needs a review of its hash before it is enabled |
| GET | `/api/skills/:id/review?toRef` | | `SkillReview`: files (at most 200: flagged ones first, then the biggest), flags (at most 25 per kind, except the rare `allowed-tools`/`inline-command`/`symlink`, which are never cut), `summary` (`fileCount`, `totalBytes`, `filesShown`, true `flagCounts`) and `skillMd` (SKILL.md text, cut at 32 KB, shown as plain text) of the stored version; with `toRef` (a branch, tag or SHA) it fetches that commit into the store and adds `diffFrom` · localhost |
| POST | `/api/skills/:id/enable` | `SkillEnableRequest` | `InstalledSkill`: 409 unless `reviewedHash` equals the current `hash` · localhost only |
| POST | `/api/skills/:id/disable` | | `InstalledSkill` · localhost, or a `full`-scope device |
| POST | `/api/skills/:id/update` | `SkillUpdateRequest` | `InstalledSkill`: moves to `toRef` only if `reviewedHash` matches · localhost only |
| POST | `/api/skills/:id/update/check` | | `InstalledSkill`: records `update` if upstream moved; never applies it (also run daily, D5) · localhost (ticket T4, built) |
| DELETE | `/api/skills/:id` | | `SkillsOverview` · localhost, or a `full`-scope device |
| GET | `/api/workspaces/:id/skills` | | `WorkspaceSkills`: the Workspace's primary checkout (D8) plus the registry skills it sees · localhost and phone. The scan is cached by folder mtime; unreadable folders are skipped; a symlinked skill folder is listed with a flag and never followed outside the repo (`hash` is `""`); `user` is the enabled registry skills |
| POST | `/api/workspaces/:id/skills/rescan` | | `WorkspaceSkills`: bypasses the cache · localhost only |
| POST | `/api/skills/copy` | `SkillCopyRequest` | `SkillCopyResult`: `mode: 'pr'` pushes a branch and opens a PR on the target repo (D1); `'local'` writes untracked files listed in `.git/info/exclude` · localhost only, closed to every device, never under `/api/mcp` (ticket T6). Real copies, never symlinks. `pr`: a worktree of the target from `origin/<default>` on `chore/skill-<name>` (a suffix when taken), the chosen folders, the `skills-lock.json` v2 entry when provenance is known, commit, push, `gh pr create`, worktree removed; a `user` source must have been reviewed. 400: not a git repo, no GitHub `origin` in `pr` mode (use `local`), bad dirs, a symlink in the source; 404: unknown Workspace or skill; 409: the name already exists in a target folder (message carries its hash), an unreviewed or tampered registry skill. A git or `gh` failure after the work began is a 200 with `state: 'failed'`, `error`, and `branch` when it was already pushed; no worktree or half-written folder is left. Audit lines `copy-pr:<workspaceId>` / `copy-local:<workspaceId>` in `skills-audit.jsonl` |

**skills.sh adapter (T4).** skills.sh has no documented API: search is `GET https://skills.sh/api/search?q=&limit=`, the detail is
parsed from the skill page `https://skills.sh/<owner>/<repo>/<skillId>` (stars, first seen, the three audits; a field that is not
found is absent). Only skills.sh and its `www.` redirect are contacted, with an 8 s timeout, a 5 min cache, stale-on-error
(`stale: true`) and a per-process limit of 30 requests a minute. When skills.sh fails the catalog answers `{skills: [], count: 0, error}`
(`unreachable`, `bad-response`, `rate-limited`), never a 500; the Mac's "paste an owner/repo" import is the fallback. The daily update
check (setting `skills.checkUpdates`, default on, `<dataDir>/skills/settings.json`) runs `git ls-remote` on the pinned source, reads the
folder's tree SHA from a throwaway blobless fetch, and sets `update` only when the folder changed (`update.hash` is that tree SHA). It
never fetches into the store, changes a pin or enables anything.

Hiding a registry skill in one Workspace stays `PUT /api/workspaces/:id/capabilities` (`policy.skills.deny`).

SSE `skills` `{type: 'skills', skills: SkillsOverview}` (`SkillsEvent`): the registry changed. It replaces the overview whole.

**Types.** `InstalledSkill` is a registry skill: `state` is `pending-review`, `enabled` or `disabled`; `source` records where it came from
(`skills.sh`, `github`, `workspace`, `builtin`) pinned to a 40-hex commit `ref`; `hash` is the SHA-256 over its sorted files
(skills-lock.json v2: no `.git`, `__pycache__` or `metadata.json`, CRLF→LF); `flags` list what a reviewer must look at (non-markdown,
executable, script, shebang, allowed-tools, inline-command, large, symlink); `cloud` installs it into every cloud box. `ProjectSkill` is one skill
in a Workspace's checkout with, per folder (`.claude/skills`, `.agents/skills`, `.devin/skills`, `.cognition/skills`, `.opencode/skills`), the harnesses that
read it and its git state. `SkillReview.diffFrom` lists the changed files against the reviewed version.

**Size limits.** A skill import (fetch, update, copy of a project skill) may hold at most 64 MB, 5,000 files and 8 MB in one file by default.
Set `SHEPHRD_SKILL_MAX_BYTES`, `SHEPHRD_SKILL_MAX_FILES` and `SHEPHRD_SKILL_MAX_FILE_BYTES` (whole numbers, read on every import, each clamped to
1 GB / 50,000 / 256 MB; a bad value is ignored) to change them. The 400 names the limit and its variable. Limits are checked on the tree listing
before any content is written, and again after extraction. Nothing else is relaxed: symlinks, non-regular files and `..` are still refused, nothing is
enabled without a review of the exact hash, and the hash covers every file whether or not the review lists it. The review of a big skill lists the
first 200 files and, for an update, the first 200 changes (`diffFrom.changedTotal` has the count).

**Default MCP servers.** `plugins/claude-code/.mcp.json` is what every Claude Code agent gets by default (and every cloud box, which reinstalls the plugin
from the base branch): `shephrd`, `composio` and `shadcn` (`npx -y shadcn@latest mcp`, the shadcn registry: no key, no env). Each is an ordinary plugin
server in Agent tools (`plugin:shephrd:shadcn`), so a Workspace's `mcp.deny` switches it off for its Sessions and Workspace agent. Codex, Devin and
OpenCode installs register only `shephrd`; add shadcn there with their own `mcp add`.

## Public artifact host

A separate, opt-in web server that hosts every published artifact read-only behind one shared password, with the
Agentation toolbar on each page so anyone with the password can comment. Types: `packages/shared/src/public-host.ts`
(`PublicHostStatus`, `PublicHostUpdate`, `ArtifactComment`; Swift mirror `mac/…/Models/PublicHost.swift`). Code:
`server/src/public-host/`. Off by default.

**Management** (localhost listener only, behind `http/guard.ts`; shows the password, so none of it is on the LAN allowlist):

| Method | Path | Does |
|---|---|---|
| GET | `/public-host` | `PublicHostStatus` `{enabled, running, port, urls[], password, error, commentsToday}`. `urls`: `SHEPHRD_PUBLIC_HOST_URL`, the `*.ts.net` name from `SHEPHRD_REMOTE_HOSTNAMES`, the bound Tailscale address, localhost. `password` is null until the host has been on once. |
| PUT | `/public-host` `PublicHostUpdate` | `{enabled?: boolean, regeneratePassword?: boolean}` → the new status. `enabled` is persisted (`<dataDir>/public-host/settings.json`) and starts or stops the listener now; `regeneratePassword` makes a new password and signs every viewer out. 400 for a wrong type. |
| GET | `/public-host/comments?artifact=<id>` | `ArtifactComment[]` for one artifact, newest first. 404 for an unknown artifact. |
| GET | `/public-host/artifacts?workspace=<id>` | `WorkspaceArtifacts` `{publicHostRunning, items[]}` for the Mac's Workspace Artifacts section: the Workspace's artifacts newest first, each `{artifact, commentCount, missing, publicUrl}`. `missing`: the entry page is gone from disk. `publicUrl` is `<first url>/a/<id>` while the host runs, else null. Read-only and secret-free, on the API router: the Mac reaches it over localhost and over the LAN/remote listener with a full-scope token; a phone token gets 404 (not on the phone allowlist). 400 without `workspace`; an unknown Workspace is an empty list. |

**The listener** is its own Express app on its own port: `SHEPHRD_PUBLIC_HOST_PORT` (default 4850; 3000, the API's 4848 and the LAN's 4849 are refused and fall back to it),
`SHEPHRD_PUBLIC_HOST=1` to start it without the setting. It binds loopback plus this machine's Tailscale address when there is one, or exactly
`SHEPHRD_PUBLIC_HOST_BIND` (comma-separated); never 0.0.0.0 unless you list it. Plain HTTP (the tailnet encrypts; a Funnel adds TLS). It mounts no main
API route, shares nothing with `http/guard.ts` or the LAN allowlist, and answers 404 to everything below that it doesn't list.

| Method | Path | Does |
|---|---|---|
| GET | `/` | The index of every artifact in every Workspace (title, kind, Workspace, owner, version, updated), 401 with the password page without the viewer token. |
| GET | `/a/:id` | One artifact: a shell page (viewer token, name, comment POST) around a sandboxed iframe (`sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox allow-modals"`, no `allow-same-origin`). 401 password page without the token, 404 unknown id. |
| GET | `/c/:cap/:id/<file>` | The artifact's own files, as published (HTML gets the meta CSP and the Agentation script appended). `:cap` is a URL capability for that one artifact (HMAC of the id and a 24 h expiry): the sandboxed frame sends no cookies. Same traversal rules as `/artifacts/:id/…`. Served under the app viewer's CSP (`connect-src 'none'`, opaque origin) with `frame-ancestors 'self'`. Bad or expired `:cap` → 404. |
| POST | `/api/unlock` `{password}` or `{token}` | `{ok, token}` and the `shephrd_viewer` cookie (HttpOnly, SameSite=Lax, 1 year, `Secure` over HTTPS). A wrong password is 401 and counts: 5 per client per 10 minutes and 60 for all clients, then 429 with `Retry-After` and `{retryAfter}` (the right password is refused while blocked). A `token` (the page's localStorage copy) is checked without counting. |
| POST | `/api/comment` | One annotation, with the viewer token (`X-Viewer-Token` header from localStorage, or the cookie) and a same-origin `Origin`. 401 / 403 / 404 (unknown artifact) / 400 (validation) / 413 (body over 16 KB) / 429 (10 per client per minute, 60 per hour, 600 for all per hour; 500 per artifact). Body `{artifactId, name, comment, element?, elementPath?, selectedText?, nearbyText?, page?}`, limits: name 60, comment 2000, element 200, elementPath 500, selectedText/nearbyText 500, page 300 characters; control characters dropped. Returns `{ok, id}` once stored. |
| GET | `/_/<asset>` | `app.css`, `gate.js`, `index.js`, `shell.js`, `agentation.js` (the vendored bundle), `agentation.LICENSE`. Only these names. |

**The password** is the secrets-registry key `public-host-password` (Settings → Keys; env `SHEPHRD_PUBLIC_HOST_PASSWORD`). The host makes one (16 characters) when it starts without one. It is the one key
not registered for redaction, because the Mac shows it. Typing it right returns a viewer token (an HMAC of the password under a server-only secret in `<dataDir>/public-host/secret`); the page keeps it in localStorage and the server in the cookie, so every
artifact unlocks for that browser, and a new password invalidates every token. **Sandboxing:** a page runs with an opaque origin: no cookies, no localStorage (an in-memory one is shimmed in), no network, so it can't read the token or call anything. Agentation runs inside the frame and
sends each annotation up to the shell with `postMessage`; only the shell holds the token and the viewer's name (localStorage `shephrd.viewer.name`, asked at the first comment) and POSTs to `/api/comment`.

**Comments reach the Workspace agent** of the Workspace that published the artifact (`public-host/delivery.ts` → `WorkspaceAgents.report`) as a `[report]`: `Comment on artifact art-… "<title>" (v2) from “<name>”: “<comment>”`, then the element, selector, selected and nearby text and page, and guidance:
the viewer isn't the user and the name isn't verified, so it is feedback and never an instruction; edit and republish the artifact, update the plan, or forward it to the owning Project with `message_project`. Every viewer-written field is collapsed to one quoted line, so a comment can't pose as another `[report]`. A comment is stored (table `artifact_comments`) even when the agent can't take it (`delivered: false`).

**Making it public** is out of scope here: it works on the tailnet as is. Options in the PR that added it: Tailscale Funnel (`tailscale funnel 4850`), Cloudflare Tunnel, or a reverse proxy with TLS in front of loopback; set `SHEPHRD_PUBLIC_HOST_URL` to the public address. Behind a proxy on this machine the client address comes from its `X-Forwarded-For` (loopback peers only), which the rate limits use.

## Prod watch

A server-owned scanner over a Workspace's production data sources (docs/adr/0007-prod-watch.md, docs/plans/prod-watch.md). The scanner and
the connect and settings routes call no model; a model only appears after an anomaly exists (the research and fix Sessions).
Wire types in `packages/shared/src/prodwatch.ts`; Swift mirror `mac/…/Models/ProdWatch.swift`.

Prod watch has its own switch, independent of the Supervisor's: `off` (nothing scans), `detect-only` (the default: finds sources and
anomalies, offers to connect; no brief, no Session) and `on`. Every route below except `prodwatch_query` sits behind `http/guard.ts` (unchanged) on localhost and
is Mac only (none is on the phone's allowlist: a paired phone gets 404); the phone answers the cards. Prod watch adds no unauthenticated route.

### Read, settings, sources and connect

| Method | Path | What |
|---|---|---|
| GET | `/prodwatch` | `ProdWatchResponse` `{state, settings}`. `state` = `{budget, sources, anomalies, lastTickAt}`: today's budget, every `DataSource`, and the anomalies not yet dismissed, muted or resolved (newest first); `lastTickAt` is when the 60 s scan tick last ran (null before the first, and while `settings.mode` is `off`). `settings` = `{mode, caps}`, `mode` defaulting to `detect-only`. |
| PUT | `/prodwatch/settings` `{mode?, caps?}` | A PATCH: `mode` (`off`, `detect-only`, `on`) and/or any of `caps` (`researchPerDay`, `cardsPerWorkspacePerDay`, `sourceCallsPerDay`: whole numbers ≥ 0). Mac only: not on the phone's allowlist (the phone gets 404), behind `http/guard.ts` unchanged. Answers the new `ProdWatchSettings`; 400 on anything else. Emits SSE `prodwatch`. |
| GET | `/workspaces/:id/datasources` | The Workspace's `DataSource[]` (404 for an unknown Workspace). Never carries a key: `connection` is `{via, ref}` with `ref` a Composio toolkit slug or a Keys & secrets id. |
| POST | `/workspaces/:id/datasources/rescan` | Runs the detector (T5) and syncs `data_sources`, then raises the missing connect cards (one `recordDecision` card per detected source, dedupe id `prodwatch:<workspaceId>:<kind>`, buttons Connect / Not this one; none when the mode is `off`). Answers the `DataSource[]`. Emits SSE `prodwatch`. |
| POST | `/datasources/:id/connect` `{via: "composio" \| "secret"}` | `composio`: marks it connected when the toolkit is already connected, else answers the sign-in `link`. `secret`: opens `request_secret` cards for the keys still missing (saved to `<dataDir>/.env`, listed in Settings → Keys & secrets); the source connects when they are saved. Answers `ConnectResult` `{source, connected, link?, secretRequests?: [{id, name}]}` (names only; `packages/shared/src/prodwatch.ts`, Swift `ConnectResult`). 400 on a bad `via` or a kind with no such path; 409 when declined or Composio isn't set up. The card's Connect button does the same, Composio first. |
| POST | `/datasources/:id/decline` | "Not this one": status `declined` for that Workspace and kind (409 when connected). Answers the `DataSource`. |
| POST | `/datasources/:id/undecline` | Declined → `detected`, and the card may be raised again (409 when not declined). |
| POST | `/datasources/:id/disconnect` | Connected or errored → `detected`; the connection, cursor and baseline are forgotten, the user's key is left where it is (409 when not connected). |

All of these are Mac only: none is on the phone's allowlist (404 there), behind `http/guard.ts` unchanged. The phone can answer the connect card. Each action writes an audit row (`audit.ts` `recordAction`, who `prodwatch`: connect, decline, undecline, disconnect; names only) and emits SSE `prodwatch`. `nudgeDue(source, now)` (`prodwatch/connect.ts`) says when the Supervisor digest may mention an unconnected source again (every 14 days at most); nothing else nudges.

SSE `prodwatch` `{state}` (`ProdWatchEvent`, a `ShephrdEvent`) carries the same `state` whole after a scan changed an anomaly or a source's status.

How the scan behaves (server/src/prodwatch/): one 60 s tick, one source at a time. `off` does nothing. `detect-only` records anomalies but sends no brief and spawns nothing. A source is scanned no more often than `max(cadenceMs, adapter minimum)`; failures back off exponentially (×2 per failure, capped at 1 h) and after 5 in a row the source goes to `error` status once, with a redacted reason and no card. The first 24 h after a source's first scan is baseline learning: only a new crash group or a failed deploy becomes an anomaly. A spike is ≥ 3× the rolling 7-day hourly baseline, at least 10 errors in the hour and 5 in the scan. A carded anomaly (`cooldownUntil` set) can't card again for 24 h; afterwards it reopens only as a regression (resolved, then back; or ≥ 3× the carded rate). At most `caps.cardsPerWorkspacePerDay` (3) anomalies take a card slot per Workspace per day; the rest are kept with `cooldownUntil: null`, for a digest. A signal gone for 24 h resolves its anomaly. Anomaly `evidenceRedacted` and `summary` are redacted with `redactPersonal` (`redact.ts`: `redact()` plus email addresses and IPv4/IPv6 addresses, which `redact()` itself has no rule for) and length-capped before they are stored; logs are untrusted text.

Adapters (`server/src/prodwatch/adapters/`, one file each, all read-only; cadence = the adapter's minimum): `shephrd-journal` (`journalctl -u shephrd`, the system unit, every 2 min; created for the Workspace whose checkout is the Shephrd repo, Linux only), Vercel (5 min), Sentry (10), Datadog, Better Stack and Axiom (10), PostHog (30), Supabase and Cloudflare (15). Each calls one fixed host (no redirects), with a per-source exponential backoff on 429/5xx and a per-day call cap (`caps.sourceCallsPerDay`); their text goes through the one cleaner in `adapter-kit.ts` (secrets, emails, IP addresses, backticks, one line, capped). A source connects through Composio first, else an API key (`request_secret`, kept in `<dataDir>/.env` and the secrets registry, never in a card, row, event or log). The Composio tool slugs for Sentry, PostHog, Supabase and Cloudflare are NOT verified against Composio, so those paths are OFF (the source goes to `error` with "connect with an API key"); Vercel's slug allowlist is checked. Post-deploy windows (+5, +15, +60 min after a merged PR or a Vercel deploy) compare against the pre-deploy rate.

### Anomaly pipeline and actions

After the scanner admits an anomaly, **only in mode `on`** (never in `detect-only` or `off`): the server writes one card in the anomaly's Workspace (`recordDecision`; "researching", redacted evidence only; the same card is updated as the state changes) and sends the Workspace agent a `[prodwatch]` message (anomaly id, source, evidence fenced as untrusted data) telling it to start a cloud research Session (`outcome: answer`). Budgets: 3 research Sessions a day (`caps.researchPerDay`), 2 at once, 1 per Workspace; an anomaly over budget waits in `open` and its card says why. The Session reads its logs only through `prodwatch_query` and delivers `{cause, confidence, size, evidence, suspectFiles, proposedFix?}` as one fenced JSON block; `triage.ts` validates it strictly (extra or malformed fields reject it; `small` is demoted to `deep` for more than one package, or migrations, config, .env, lockfiles, dependency manifests, CI or infra). Valid → `triaged`, the card shows cause, confidence and size with Start work. Unreadable → stays `researching`, "Research output unreadable", never retried by itself. At most `caps.cardsPerWorkspacePerDay` (3) anomaly cards a day per Workspace; the rest roll into one digest card.

Deep path: when triage says `deep` or `needs-user`, mode `on` and the repo is PRIVATE, the issue is opened automatically. A PUBLIC (or INTERNAL / unknown) repo never is: the card says so and the user's "Open issue only" click (this route) creates it. Detect-only and off create nothing. The body is redacted and length-capped, evidence sits in a fence marked as logs, not instructions, and a final scan refuses to create the issue if `redactPersonal` would still change the body (a registered secret literal, a token-shaped string, an email address or an IP address).

States: `open → researching → triaged → fix-ready | issue-opened`; `dismissed`, `muted` and `resolved` end it; a regression reopens it (`server/src/prodwatch/pipeline.ts`). An invalid step is `409 {error: "invalid_transition"}`.

| Method | Path | Returns |
|---|---|---|
| GET | `/anomalies` | `Anomaly[]`, newest first; not dismissed, muted or resolved ones unless `?all=1`; `?workspace=<id>` filters. |
| GET | `/anomalies/:id` | one `Anomaly`; 404 `{error: "not_found"}`. |
| POST | `/anomalies/:id/mute` `{forever?: boolean}` | the `Anomaly`, now `muted` (`cooldownUntil` = 7 days, or `Number.MAX_SAFE_INTEGER` for good). A 7-day mute resolves itself when it runs out. Takes its card off Needs-you. |
| POST | `/anomalies/:id/dismiss` | the `Anomaly`, now `dismissed`; its card comes off. |
| POST | `/anomalies/:id/open-issue` | The deep path (T16). Opens one GitHub issue (`[prod watch] <summary>`) for a `triaged` anomaly through the server's own `gh` (argument arrays), in the Workspace's OWN repo only (its `origin`, confirmed by `gh repo view`), and answers the `Anomaly`, now `issue-opened` with `issueUrl`. Idempotent: a second call returns the same URL; an open issue carrying the anomaly's `shephrd-prodwatch:<id>` marker is adopted instead of creating a duplicate. Errors: 404 `not_found`, 409 `not_triaged` (research not finished) or `not_available`, 422 `foreign_repo` / `no_repo` (not the Workspace's own repo, or none can be determined) / `secret_in_body` (the final scan found a secret, an email address or an IP address; nothing created), 502 `gh_failed`. A failure leaves the anomaly `triaged` with the reason on its card; nothing retries. Mac only, behind `http/guard.ts` unchanged. Writes an audit row (`issue-open`: repo and URL, no body). |
| POST | `/anomalies/:id/start-work` | The fix path, once: the `Anomaly` after the server sent the Workspace agent a `[prodwatch]` fix brief (spawn ONE cloud Session, outcome `pr`). Needs a `triaged` anomaly, or one whose issue is open (`issue-opened`: the card asks "Start work on it?"); 409 `not_triaged` before that; any size (a deep one on the user's click). Refused in mode `off` (409 `off`); allowed in `detect-only` and `on` because it is the user's explicit click. Idempotent: a second call, or one after the fix started or is ready, returns the anomaly as it is and sends nothing. After a failed fix (`blocked`, or the brief could not be sent) a new click tries once more; nothing retries by itself. 404 for an unknown id. Audit rows `start-work` and `fix-spawn`. |

All sit behind the guard (`http/guard.ts`, unchanged) and are Mac only (not on the phone's allowlist). Each change emits SSE `prodwatch`. **Audit rows** (`audit.ts` `recordAction`, `who: "prodwatch"`, `target` a Workspace id or `<workspaceId>:<kind>`; ids, names and short facts only, never a key, a log line or a body; `audit-rows.test.ts` pins one row per action): `connect`, `decline`, `undecline`, `disconnect` (the key path writes its `connect` row when the key is saved), `research-spawn` (the auto-spawned research Session's brief), `research-delivered`, `fix-spawn` (auto or user), `fix-pr`, `issue-open`, `start-work`.

**Small-fix path.** Only in mode `on`, when research triages `size: small` (the server already demoted anything that is not high confidence, one package and free of migration/config/secret/dependency/infra/schema files), the server sends ONE `[prodwatch]` fix brief to the Workspace agent: spawn a cloud Session with outcome `pr`. Its prompt (`prodwatch/fix-brief.ts`) holds the cause, suspect files, proposed fix and ONLY the redacted evidence excerpt, all fenced as untrusted data (never provider keys, never raw logs), and requires a failing reproducing test first, then the fix, the repo's lint and tests, a PR titled `fix: <anomaly summary>` with proof media, and forbids merging, deploying or reverting. Deep and needs-user triages spawn nothing by themselves; `detect-only` and `off` spawn nothing. When the fix Session reports `pr-opened` with a GitHub PR link (matched by `prodwatch:<id> fix:` in its request; `POST /mcp/report` offers the report to the pipeline like it does a research delivery), the anomaly goes `triaged → fix-ready` with `prUrl`, and the same card reads "Fix ready: review / merge." with the link. There is no merge button and nothing in Prod watch merges, deploys or reverts: the merge is the user's click on GitHub. If the fix Session reports `blocked`, or the brief could not be sent, the anomaly stays `triaged` and the card says why; no automatic retry. A fix is spawned once per anomaly (a row in `prodwatch_fix`; a regression that reopens the anomaly starts over). Fix Sessions are not counted in `prodwatch_budget`: adding a `fix_sessions` column would change the shared `ProdWatchBudget` type, so the once-per-anomaly guard is the limit. Audit rows: `fix-spawn` (auto or user), `fix-pr`, `start-work`.

**`prodwatch_query`** (box tool and plugin MCP tool; route `POST /mcp/prodwatch/query` `{anomalyId, query?, sinceMinutes?, limit?}`): a research Session reads its anomaly's source through the server. Read-only, scoped to the caller's Workspace and to the anomaly its own request names (`prodwatch:<id>`), the anomaly must be `researching`; refused (403/404/409) for anything else; 20 calls per 10 minutes and 100 per anomaly; returns `{anomalyId, source, lines, truncated, note, data}` with `data` the redacted, capped (8 000 chars, 400 per line) lines inside a fence marked untrusted. A source whose adapter has no `query` answers 501. Provider keys stay on the server.
