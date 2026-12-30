# STRUCTURE: packages/shared

The wire contract between server and web. It is type-only: import it with `import type` so nothing ships at runtime.
The one exception is `REVIVE_REQUEST` (`src/revive.ts`), the Revive request's verbatim text: the web's Revive panel and the
PA's `send_revive_request` tool both send it, so it lives here once. Keep its text verbatim. Add no other runtime values.

| Type | Meaning |
|---|---|
| `AgentStatus` | herdr lifecycle: `idle`, `working`, `blocked`, `done`, `unknown`. |
| `RunnerPin` / `RunnerChosenBy`, `Workspace.runnerDefault` | The Workspace's pinned runner and who decided a Session's/Worker's runner; `ExecutionInfo.reason/chosenBy` and `SessionInfo.runnerReason/runnerBy` carry the one-line why (additive, M7). |
| `ExecutionInfo` / `NomacInfo` | `Orchestrator.execution` (docs/API.md "Where Sessions and Workers run"): where a Session and its Workers run (Instabox box ids, local count, the local-fallback reason, NoMac active/machine/inBoxes); `SpawnedAgent` gained `runner` / `box` / `note`; `SpawnWorkerResult.note`. Swift: `ExecutionInfo`, `ExecutionWorkers`, `NomacInfo` in `Wire.swift`. |
| `HarnessId` | `Agent.harness`, `SpawnedAgent.harness`, `Orchestrator.harness` (its Lead's): the harness an agent runs on, for the apps' harness mark. `claude`, `codex`, `opencode`, `devin`, `eve`, any other herdr kind as is, or `unknown`. Set from launch (the `shephrd_harness` pane stamp), so it is known while `kind` is still `unknown`. `WorkspaceAgentState.harness` is an `OrchestratorHarness`. Swift: optional `harness` on each mirror plus `harnessId` (falls back to `kind`) and the `Harness` enum in `Wire.swift`. |
| `Agent` | One unstamped agent pane (a Lead or Co-located agent). `paneId` addresses it for content, prompts and keys. `handle` is what you type after `@` to message it in its channel. `kind` is always set: `unknown` while herdr has not detected the agent (a tab that is starting). |
| `Orchestrator` | One tab = one channel. `id` is the herdr tab id. `agents[]` is leftmost-first, so `agents[0]` is the Lead agent and `leadPaneId` is its pane. `spawnCount` counts its Spawned agents and `spawned[]` lists them (`SpawnedAgent`: pane, kind, role, status); `needsYou` is true when the Lead or any Spawned agent is blocked. `verdict` is the latest Status check's, absent until the first check. |
| `Verdict` / `VerdictName` / `VerdictSource` / `LayaAnswer` | A Status check's result: the Verdict (`progressing`, `needs-you`, `stalled`, `run-done`, `resting`), its `confidence`, its `source` (`laya` or `fact`) with the `fact` in words, Laya's raw `LayaAnswer` (per-Verdict probabilities and `asksYou`), and your `correction`. `checkId` names the logged check. |
| `LayaStatus` | `FleetState.laya`: `idle`, `loading`, `ready` or `unavailable`, the `problem` in words, and the `modelDir`. |
| `SpawnCount` / `SpawnTally` | `Orchestrator.spawnCount`: live Spawned agents split into `planners` and `tasks`, each with `total`, `working` and `blocked`. `planners` is a `PlannerTally`: its `inProcess` counts planners from the Lead agent's Planner declaration, which are in `total` but have no status. |
| `UnattributedCount` | `Workspace.unattributed`: agents with no known Orchestrator, kept apart by kind: `unstamped` (in a Worktree workspace, no Parent stamp) and `parentGone` (stamp names a pane that no longer exists). Each is a `SpawnTally`. Never part of a Spawn count. |
| `Workspace` | One herdr workspace (never a Worktree workspace): `orchestrators[]` in herdr tab order. `id` is the herdr workspace id. `unattributed` counts its repo's Unattributed agents. |
| `WorkspaceProfile` | `Workspace.profile`: what the Workspace profiler read from the repo in the background: `state` (`syncing`, `profiling`, `ready`, `failed`), the project's `name` as people write it, a one-line `description`, the `github` `owner/repo`, `logoUrl` (same-origin, or null; mirrors `Workspace.logo.url`), the `sha` it was read at and the latest `sync`. Absent when the Workspace is never profiled. |
| `WorkspaceLogo` / `WorkspaceLogoKind` | `Workspace.logo` (server `workspaces/logos.ts`): `status` (`pending`, `fetching`, `found`, `none`, `failed`), `url` (`/api/workspaces/:id/logo?v=<foundAt>`, a 256 px PNG; null until found), `kind` (`app-icon` › `logo` › `favicon` › `readme` › `manifest` › `agent` › `social` › `github`), `kind` also `manual` (a per-Workspace override), `source` (repo-relative path, `github:<owner>` or `override:<file>`), `ground` (`dark` / `light` / null: the tile a transparent logo needs), `foundAt`, `attemptedAt`, `error`. Absent for a Workspace with no profilable root. With no logo, clients draw a monogram (Swift `Monogram` in `Wire.swift`). |
| `WorkspaceSync` | One sync of a Workspace's checkout with its remote at app start: `head` after it, `branch`, `upstream`, `ahead` / `behind`, `pulled` (commits fast-forwarded), and `note` (why it wasn't fetched or pulled). |
| `FleetState` | Everything in the sidebar and rail, plus the herdr connection flag, `herdrStart` (Shephrd starting herdr itself, `HerdrStart`: `starting` / `failed` + message; null otherwise) and Laya's status. |
| `ChatMessage` / `ToolCall` | Transcript entries. `role: 'tool'` groups consecutive tool calls. `streaming?: true` marks a reply still arriving (a Claude `stream:` draft or an eve part before it completes); apps draw a caret after it. |
| `ReplyRef` | `ChatMessage.replyTo`: the message one of yours replies to (`id`: a message id or a Needs-you item id; `quote`: one line, ≤ 140 chars). Derived by the server from the reply header in your text; see docs/API.md "Replies". Swift mirror `ReplyRef` in `Wire.swift`. |
| `ChatRelay` | `ChatMessage.relay`: a user turn another agent sent this one (`from`: `workspace-agent` / `project-agent`; `body`: the text without its tag), parsed on the server (`relayOf`, `server/src/transcripts/notice.ts`). Both apps draw it as a collapsed notice line ("Received a message from …", RelayViews.swift), never as your bubble. Swift: `ChatRelay` in Wire.swift. |
| `ChatNotice` | `ChatMessage.notice`: a user turn Shephrd wrote, parsed on the server (`server/src/transcripts/notice.ts`): `kind` (`report` / `reminder` / `compaction` / `shephrd`), the one-line `summary`, `body` (the text without its tag), `name` / `tabId` (the Session it is about), `title` (a reminder's or a `[shephrd]` prompt's). Both apps draw the turn as a chip from it (`SystemChips.swift`), never as your bubble. |
| `MessageAck` / `AckTarget` | `ChatMessage.ack`: how the Workspace agent handled a message you sent (`state` working/done/error, `kind` replied/sent/started/noted, `targets`, `error`). Workspace agent chat only; see docs/API.md "Message acks". |
| `ChannelContent` | Either `transcript` (structured) or `terminal` (raw pane text). |
| `TabAgentKind` / `NewTabImage` / `NewTabRequest` / `NewTabResult` | `POST /api/workspaces/:id/tabs`: the harness (`claude`, `codex`, `opencode`, `devin`; `TAB_AGENT_KINDS` lists them for validation, and the Swift mirror is `TabAgentKind` in `Wire.swift`), the first Message (required; the tab is labelled from it) and optional base64 images; back come the herdr tab id and the agent's pane. `NewTabRequest.kind` is optional: omitted → the `orchestrator` primary harness. |
| `HarnessSettings` | `GET`/`PUT /api/settings` (docs/API.md "The primary harness"): `{orchestrator, worker}`, the `TabAgentKind` a new agent starts on per level when the caller didn't pick one (`server/src/settings.ts`, `<dataDir>/settings.json`; both `claude` until changed). PUT takes either field alone. Cloud Sessions and the headless Workspace agent always run Claude Code. Swift mirror in `Wire.swift`, edited in the Mac's Settings → General and the phone's "All projects" (LAN allowlist). |
| `CloseCheck` / `CloseFinding` / `CloseResult` | The Close check before a tab is closed from the app. Each finding has a `kind` (`uncommitted`, `unpushed`, `open-pr`, `working`, `blocked`, `spawned`, `laya`), a `severity` (`warn` pauses the close, `info` never does), a line of text, and optional `detail` and `url`. `laya` carries Laya's P(unsaved) and P(pending), or the `problem` when it didn't run. `CloseResult.closed` is false when a warning paused the close. |
| `ClosePreview` / `ClosePreviewFacts` / `ClosePreviewSummaryStatus` / `CloseSessionRequest` / `CloseSessionResult` | The tab close button (`/api/sessions/:id/close-preview`, `/close`). It covers whether the tab is `active` and why (`reasons`), the facts from herdr, git and the plan (`branch`, `uncommitted`, `unpushed`, `workers`, `plan`, `working`, `waiting`, `gitRead`), whether closing is `lossy`, and the optional AI `summary` with its `summaryStatus` (`ready`, `timeout`, `failed`, `skipped`). The close result carries the `closedId`, `removedWorktree`, `stoppedWorkers`, and a fresh `preview` when an unconfirmed close met an active tab. Mirrored in `mac/…/Models/Wire.swift`. |
| `PanePrompt` / `PromptOption` | `GET /api/agents/:paneId/prompt`: `parsing`, `failed` (with `error`), or `ready` with the parsed `prompt` (`question`, `options[]` of `{key, label, description}`, `freeText`), or `prompt: null` when the screen isn't waiting on a choice. `key` is the keystroke that picks the option. |
| `PendingPrompt` / `PendingPromptOption` / `PendingPromptQuestion` / `PendingPromptAnswer` | A Claude Code prompt held open by the plugin's hooks (in `shephrd.ts`): `kind` `question` (AskUserQuestion; every question in `questions`, the first one's `title` = header, `body` = question, `options`, `multiSelect`; each question's `layout` is `buttons` or `boxes`, type `PendingPromptLayout`) or `permission` (`tool`, the exact `command`, `alwaysRule` for "don't ask again", options with `effect` `allow` / `allow-always` / `deny`). On `Orchestrator.pendingPrompt` and `AttentionItem.prompt`. `PendingPromptAnswer` is `POST /api/prompts/:id/answer`'s body (`cancel`, or `answers[]` of `choices` / `text`). Swift mirror in `Wire.swift`. |
| `ScreenPrompt` / `ScreenPromptAnswer` / `ScreenPromptAnswerResult` | A prompt an agent pane is stuck on, read off its screen (in `shephrd.ts`; docs/API.md "Screen prompts"): `id` (`sp_…`, the pane and what it asks), `paneId`, `kind` `menu` / `yesno` / `unknown`, plain-English `question`, `detail` (command, folder, package), `options[]` of `{key, label, description}` in screen order, `freeText`, `destructive` + `reason`, `screen` (its last lines), `agent`, `at`. On `AttentionItem.screenPrompt` (`blocked:<pane>:<id>` and idea `stuck:<ideaId>:<id>` cards) and `Idea.needsYou` (ideas.ts; plus `IdeaItem.needsYou` on the running item). `ScreenPromptAnswer` is `POST /api/screen-prompts/:id/answer`'s body (`option` 0-based, or `text`); the result says whether the agent `movedOn`. Swift mirror in `mac/…/Models/ScreenPrompt.swift`. |
| `SecretRequest` (`kind`, `accept`, `maxBytes`, `envTarget` for a file request, `SecretKind`) / `SecretAnswer` / `SecretAnswerResult` | `request_secret` (docs/API.md "Secret requests"): the open request on its Needs-you card (`AttentionItem.secret`: `name`, `why`, `target`, `replaces`, `who`, ids, times), the app's answer (`{value}` or `{cancel: true}`) and the route's reply, which never carries the value. Swift mirrors `SecretRequest` / `SecretAnswer` in `Wire.swift`. |
| `FeedbackReport` / `FeedbackCategory` / `FeedbackVerdict` | `submit_feedback` (docs/API.md "Agent tools"): a problem a Session or Worker flagged to the Workspace agent (`stuck` / `failing` / `weird` / `other`), its `status` (`new`, then `triaged-<verdict>`), the triage note and the fix Session for a valid one. Server-stored (`feedback_reports`); the wire never carries it — it reaches the apps as a `report` "Needs you" card (`AttentionItem.kind` includes `report`, the informational feedback card). |
| `FeedPost` / `FeedKind` | Group chat (#fleet-updates) Updates, keyed by `workspaceId`, naming their Orchestrator in `orchestratorId` (null on older rows). Posted kinds: `needs-you`, `run-done`, `progress`, `pr`, and the PA's announcements (`role: 'pa'`, with `origin`): `pa-command` (a fallback shell / herdr CLI command, in `detail`) and `pa-action` (a Message or Revive request it sent), and `message` (`role: 'you'`: your `@name` Message to one Orchestrator from the Group chat, #12). The rest only render older rows. |
| `ServerEvent` | The SSE union: `state`, `messages`, `feed`, and the PA's `pa-status`, `pa-message` (whole message, new or replaced) and `pa-delta` (text appended to a streaming reply). |
| `FallbackReason` | Why a chat was read from the screen (`TranscriptStats.fallbacks`): `codex-not-found` / `devin-not-found` / `opencode-not-found` for a harness whose transcript isn't found yet, `no-transcript-harness` for one Shephrd reads none for, `cloud-pane` for a cloud Session's mirror pane (expected: `fallbacks.expected`). |
| `PaAgent` | The PA's harness: `claude` or `codex`. |
| `PaMessage` | One PA chat turn (`user`, `assistant`, or `system`), with the `workspaceId` it was sent from, and the `streaming` / `error` flags. A reply carries its `tools` (`PaToolUse[]`: name, hint, `fallback`, status) and its turn's `origin`. `via: 'group-chat'` marks a turn typed in `workspaceId`'s Group chat (and its reply), which that Group chat shows too; `endedAt` is when a reply finished. |
| `PaOrigin` | `prompted` (you asked) or `unprompted` (Fleet HQ woke the PA). Tags PA replies and the PA's Group chat posts. |
| `PaStatus` | The PA's `agent`, `busy`, and `problem` (plain-words reason it can't run, e.g. acpx missing), plus `installed` harnesses, the `model` in use (null = harness default), the saved `settings`, `starting` (the acpx session is being set up) and the verbatim `standingInstructions`. |
| `PaSettings` | `PUT /api/pa/settings` body and `<dataDir>/pa/settings.json`: `agent` (null = automatic, Claude Code first) and `model` (null = harness default). |
| `PaChat` | `GET /api/pa`: `status` plus `messages`. |

Add later per-channel fields on `Orchestrator`, as `verdict` was, rather than on `Agent`.

When you change a type, run `npm run lint` from the root. It typechecks all three packages.

## rich-ui.ts

The rich agent UI catalog, re-exported from `index.ts` (`export type *`) and carried on `ChatMessage.rich`
(`RichSegment[]`: `markdown`, `ui`, `invalid`, `pending`). `UiNode` is a union discriminated by `type`: `Table`,
`BeforeAfter`, `KeyValue`, `Stat`, `StatusList`, `Callout`, `Card` and `Row` (the two with `children`), `Code`, `Markdown`,
`PRRef`, `SessionRef`, each with its props interface (`TableProps`, `BeforeAfterProps`, `Side`, …). The shared unions are
`Tone`, `Cell`, `ColumnKind`, `RowMark` and `Status`. The validator lives in `server/src/rich-ui/`, since this package has no
runtime code. The Swift mirror is `mac/…/Models/RichUI.swift`, with `Ui`-prefixed names. The wire format is in `docs/API.md`.

## terminal.ts

`TerminalInfo`, `TerminalEvent` (`hello` / `output` / `state` / `closed`), `TerminalRunRequest`, `TerminalCreateRequest`: the server's shells (`/api/terminals`). Swift mirror: `mac/Sources/Shephrd/Models/Terminal.swift`.

## takeover.ts

`TakeoverEvent` (`hello` / `screen` / `writer` / `closed`), `TakeoverCursor`, `TakeoverWriter`, `TakeoverClaim(Request)`, `TakeoverInputRequest`, `TakeoverReleaseRequest`: taking over a Session's real terminal (`/api/agents/:paneId/takeover*`). Swift mirror: `mac/Sources/Shephrd/Models/Takeover.swift`.

## devlog.ts

| `DevLogLevel` / `DevLogEntry` / `DevLogPage` | `GET /api/dev/logs` (docs/API.md "Dev mode"): one redacted server log line `{seq, ts, level, text, requestId?}` and a page of them with `next` and `gap`. Swift mirror in `mac/…/Models/DevLogWire.swift`. |

## lan.ts

Phone access over the same Wi-Fi (docs/API.md "Phone access (LAN)"), re-exported from `index.ts`: `LanStatus` (`GET /api/lan`,
localhost only; `remote: LanRemote` `{host, hostnames}` for a server on a remote box over Tailscale), `LanDevice` (`expiresAt` = lapse time if unused, slid on every use), `LanPairing` (`code`, `expiresAt`, `link`: the QR code's `shephrd-mobile://pair?url&code&fp`),
`LanSettingsRequest`, `LanPairRequest` / `LanPairResponse` (`POST /lan/pair` on the LAN listener), `LanMe` (with `push`),
`LanPushRequest` / `LanPush` (`POST /api/lan/push`: the device's APNs token, gateway and mute switch). Device scopes:
`LanScope` (`'phone' | 'full'`) on `LanDevice` (`expiresAt` = lapse time if unused, slid on every use), `LanPairing`, `LanPairResponse` and `LanMe`, and `LanPairingRequest {scope?}`
(`POST /api/lan/pairing`); Swift keeps `scope` as an optional string (`LanScope.phone` / `.full`, nil from an older server). The Swift mirror is
`mac/…/Models/Lan.swift`, compiled into both the Mac app and the iOS app. `LanPairing.link` is `shephrd-mobile://pair?url&code&fp&name`
for a phone code and `shephrd://pair?…` for a full one; `LanPairResponse.server` is the `ServerInfo` below (optional in Swift). A full code is what a Mac in client-only mode (no local server) pairs with; it needs no other wire type.

## server.ts

`ServerInfo` `{id, name, hostname, os, version, herdrVersion, api?}` (`GET /api/server`, `LanPairResponse.server`), re-exported from
`index.ts`: which Shephrd server this is; `id` is stable across restarts and IP changes, so clients key their connections by it.
Swift mirror: `ServerInfo` in `mac/…/Models/Lan.swift`. `api` is `ApiCompat` `{level, minApp}` (docs/API.md "API level"; its doc comment says when to raise each; Swift `ApiCompat` in `Models/Lan.swift`), absent from an older server.

## composio.ts

Outside apps through Composio (docs/API.md "Composio"), re-exported from `index.ts`: `ComposioStatus` (`GET /api/composio`,
also read-only on the LAN listener: `configured`, `keySource`, `userId`, `apps: ComposioApp[]` featured with `connected`,
`connections: ComposioConnection[]`, `workspaces: ComposioWorkspace[]` with `sessions`, `error`), `ComposioToolkit` / `ComposioToolkitPage` (`GET /api/composio/toolkits`: the catalog with `authSchemes`, `noAuth`,
`connection`), `ComposioKeyRequest`, `ComposioConnectRequest` / `ComposioConnectResponse` (`redirectUrl`),
`ComposioWorkspaceRequest`. `ComposioStatus` also has `envFile` and `keySource: 'env-file'`; connections carry `name`/`logo`. None carries the API key.
The Swift mirror is `mac/…/Models/Composio.swift`, compiled into both the Mac app and the iOS app.

## credits.ts

Credits and quota (docs/API.md "Credits and quota"), re-exported from `index.ts`: `CreditsResponse`, `CreditSnapshot`, `CreditPoint`, `CreditState`, `CreditRange`. Swift mirror: `mac/…/Models/Credits.swift` (lenient: unknown states read as `.unknown`, a bad provider is skipped).


## setup.ts

Server setup (docs/API.md "Server setup"), re-exported from `index.ts`: `SetupStatus`, `SetupTool` (`SetupToolId`,
`SetupToolKind`), `SetupLogin`, `SetupCodeRequest`. Swift mirror: `mac/…/Models/Setup.swift` (Mac only).

## update.ts

Updates (docs/API.md "Updates"), re-exported from `index.ts`: `UpdateStatus`, `UpdateTarget`, `UpdateState`, `UpdateChange`,
and `ServerLifecycleEvent` (the `server-lifecycle` member of `ServerEvent`: the server updating or about to restart).
Swift mirror: `mac/…/Models/Updates.swift` (also compiled into the iPhone app: `Wire.swift` needs `ServerLifecycle`).

## instabox.ts

Settings → Instabox (docs/API.md "Instabox"), re-exported from `index.ts`: `InstaboxStatus` (with `InstaboxLogin`,
`InstaboxSecretStatus`), `InstaboxSettingsRequest`, `InstaboxTokenRequest`, `InstaboxTokenResponse`. No token is ever
returned. The Swift mirror is `mac/…/Models/Instabox.swift` (Mac only).

## orchestrator-model.ts

The Anthropic-compatible endpoint and model the headless Workspace agents run on (docs/API.md "Orchestrator model"),
re-exported from `index.ts`: `OrchestratorModelUpdate` (`PUT /api/orchestrator/model`, a PATCH: absent keeps, `null`
clears, a string sets `baseUrl`/`model`/`token`) and `OrchestratorModelStatus` (`GET`: `baseUrl`, `model`,
`tokenSource` `'file'|'env'|'env-file'|null`, `envOverrides {baseUrl, model, token}` — fields the server's env or env
file pins, so a PUT can't change them). The token is never returned. The Swift mirror is
`mac/…/Models/OrchestratorModel.swift`; `OrchestratorModelUpdate` there encodes each field as keep/clear/set with a
custom `encode(to:)`, so `.clear` writes an explicit JSON `null`.

## phone-settings.ts

The iPhone's Settings page (docs/API.md "Phone settings"), re-exported from `index.ts`: `PhoneSettings` (`agents`,
`agentKinds`, `orchestrator`: `PhoneOrchestratorSettings` with the Claude `endpoint` as host + model + `tokenSet` and
`eve` as default model + host + `keySet`; `sandbox`: `PhoneSandboxSettings`, Instabox's switch and caps with their
limits) and `PhoneSettingsUpdate` (every part optional; the server refuses unknown fields). A projection of the
orchestrator and Instabox types above: never a token, key, endpoint URL path, sign-in code or account. Swift mirror:
`mac/…/Models/PhoneSettings.swift`, compiled into the phone too.

## skills.ts

The Skills wire contract (docs/API.md "Skills"), re-exported from `index.ts`: `InstalledSkill` (a registry skill: `state`, `source: SkillSource`
pinned to a 40-hex `ref`, content `hash`, `reviewedHash`, `cloud`, `flags: SkillFlag[]`, `audits`, `update`), `ProjectSkill` (one skill in a
Workspace's checkout, per `.claude|.agents|.devin|.cognition/skills` dir with its `gitState`), `SkillsOverview` (`GET /api/skills`),
`WorkspaceSkills` (`GET /api/workspaces/:id/skills`), `CatalogSkill` / `CatalogResult` / `CatalogDetail` (skills.sh), `SkillReview`, the
requests `SkillImportRequest` / `SkillEnableRequest` / `SkillUpdateRequest` / `SkillCopyRequest`, `SkillCopyResult`, and `SkillsEvent`
(SSE `skills`, in the `ServerEvent` union). Swift mirror: `mac/…/Models/Skills.swift` (compiled into both apps); change both together.

## agent-instructions.ts

The ⋯ menu's read-only views (docs/API.md "Agent instructions"): `AgentInstructions` (`files: InstructionFile[]`, `playbook`, `brief: BriefSection[]`), `AgentSkillList` / `AgentSkillEntry` / `AgentSkillContent`. Types only, re-exported from `index.ts`. Swift mirror: `mac/…/Models/AgentInstructions.swift`; change both together.
Later tickets add optional fields only.
`ComposerSkills` / `ComposerSkill` / `ComposerCommand` / `ComposerSkillSource` (`GET /api/workspaces/:id/composer-skills`, the composer's `/` autocomplete; Swift mirror `Models/SlashSuggest.swift`, Mac and iPhone).

Taught skills (docs/API.md "Taught skills"; the skills the user teaches the Workspace agent in chat, kept in `shephrd.db`):
`TaughtSkillVersion` (one version, never overwritten: `version`, `description`, `body`, `status: 'published' | 'draft' | 'rejected'`,
`createdAt`, `updatedAt`, `createdBy`, `approvedBy` — `auto` for a first version —, `approvedAt`, `approvalRequest`: the open
`req_…` while a draft waits), `TaughtSkillSummary` (`GET /api/workspaces/:id/taught-skills`: `id`, `scope: 'owner' | 'workspace'`,
`name`, `description`, `live` and `draft` version numbers, `versions` count, `updatedAt`) and `TaughtSkillDetail`
(`GET …/taught-skills/:name`: `id`, `scope`, `name`, `live`, `draft`, `versions: TaughtSkillVersion[]` newest first). No Swift mirror
yet: no client calls these routes; add the mirrors in `Models/Skills.swift` with the first screen that reads them.

## keys.ts

Settings → Keys & secrets (docs/API.md "Keys & secrets"), re-exported from `index.ts`: `KeysStatus` (`keys`,
`devices: LanDevice[]`), `KeyEntry` (id, title, name, `usedBy`, `set`, `hint` — `…abcd` at most, null on the phone —
`location` and `sources` as `KeyLocation {kind: KeyStore, label, path}`, `changedAt`, `breaks`, `actions: KeyActions
{set, remove, revoke}`, `revokeNote`, `note`), `KeySetRequest {value}` and `KeyRevokeRequest {confirm: true}`. No type
here carries a value. Swift mirror: `mac/…/Models/Keys.swift`, compiled into the phone too.

## capabilities.ts

Agent tools: the MCP servers and skills each harness gives an orchestrator (docs/API.md "Agent tools"), re-exported from
`index.ts`. Names only: no type here can hold an env value, a header, a URL query string or an argument. `CapabilityScope`
`claudeai` (live only) marks a claude.ai connector, which clients don't count as a problem when it `needs-auth`.
`CapabilityInventory` (`GET /api/capabilities`: `mcps: McpInventoryEntry[]` with per-harness `McpHarnessEntry`
`{present, enabled, scope, transport, command}`, `sensitive` + `sensitiveReasons`; `skills: SkillInventoryEntry[]`;
`errors`; `builtAt`), `WorkspaceCapabilityPolicy` (`{mcp: {deny, optIn}, skills: {deny}}`, all empty = inherit) and
`WorkspaceCapabilities` (`GET/PUT /api/workspaces/:id/capabilities`), `AgentCapabilities` with `AgentMcp` /
`AgentSkill` (`GET /api/agents/:paneId/capabilities`, `source: 'live' | 'config'`), `CapabilitiesEvent` (SSE
`capabilities`, in the `ServerEvent` union), `SkillLinkStatus` / `SkillLinkEntry` (`/api/capabilities/skills-link`).
The file is the fleet run's shared contract: change it only together with its Swift mirror,
`mac/…/Models/Capabilities.swift` (compiled into both the Mac app and the iOS app).

## shephrd.ts

Shephrd's own wire types, re-exported from `index.ts` (`export type *`): `AgentLevel`, `ProjectPlan` / `Wave` / `Todo` /
`PullRequest`, `Meeting` / `NewMeetingRequest` / `MeetingKind`, `Alignment` / `AlignmentQuestion`, `OrbState`, `WorkerContent`,
and `ShephrdEvent` (`plan`, `meetings`, `alignment`), which is part of `ServerEvent`. `AttentionSummary` / `AttentionSummaryItem` / `AttentionVerb` are the widgets' one-request Needs-you (`GET /api/attention/summary`); Swift mirror `mac/…/Models/AttentionSummary.swift` (Foundation only). `Orchestrator` gained `level` and `plan`;
`Workspace` gained `workspaceAgentId`; `TabAgentKind` gained `opencode`. The Mac app mirrors these as Codable structs
(`mac/`, see STRUCTURE_MAC.md), so change both sides together. The routes are in `docs/API.md`.

`SlackSummary` / `SlackTriageItem` / `SlackTriageKind` / `SlackTriageWork` / `SlackAddressReason` / `SlackSummaryState`
/ `SlackWorkRequest` / `SlackItemResult` (`slack.ts`): the Overview's Slack card (`GET /api/slack-summary`), a triage
list: the window's start (the earlier of local midnight and 12 h ago), its state (`ready` / `no-composio` /
`not-connected` / `error`), and `items` newest first, each `{id, kind: bug|feature|ask, summary, who, channel,
channelKind, at, permalink, messages, addressed, work}`; `work` (after "Work on it") is the ledger request it became,
with its live status and Session. `ShephrdEvent` has `slack-summary` `{summary}`. Swift mirror:

`mac/Sources/Shephrd/Models/SlackSummary.swift` (shared into the iPhone app).

`ActionItemsSummary` / `ActionItem` / `ActionItemSource` / `ActionItemSourceStatus` / `ActionItemWork` / `ActionItemWorkRequest` / `ActionItemResult` / `WisprEntry` / `WisprIngestRequest` / `WisprIngestResult` (`actionItems.ts`): the Overview's Action items card (`GET /api/action-items`): to-dos pulled from Granola meetings and Wispr dictation (`items` newest first, `sources` with each source's state; only extracted lines, never source text). `ServerEvent` has `action-items` `{summary}`. Swift mirror: `mac/Sources/Shephrd/Models/ActionItems.swift` (compiled into the iPhone app too, for `ServerEvent`; only the Mac has the card).

`Standup` / `StandupPr`: one project's (Workspace's) standup for the Overview page (`GET /api/standups`), written about
the project as a whole: `done` (last 24 h: merged PRs and delivered work), `doing`, `blocked` (needs you), `next` (string
lists), plus `needsYou`, `agents` (how many it was built from), its in-repo PRs, `lastActiveAt`, `generatedAt` and
`source` (`model` | `facts`); `id` is the Workspace id. `ShephrdEvent` gained `standups` `{workspaceId, standups}` (that
Workspace's one card, or empty). Mirrored in the Mac's `Models/Wire.swift`, which the iPhone app compiles too.

`CallStartRequest` / `CallSession` / `CallRail` / `CallRailItem` / `CallToolRequest` / `CallToolResult` / `CallAction` /
`CallTranscriptLine` / `CallEndRequest` / `CallEndResult` / `CallErrorCode` / `CallError`: a live voice call with a
Workspace's agent (docs/API.md "Calls"). `CallSession.clientSecret` is the short-lived OpenAI secret (`ek_…`), returned
only by `POST /api/calls`, never the API key. `CallStartRequest.topic` is an optional opening topic; `CallErrorCode`
`budget` (429) is the daily spend cap. Mirrored in the Mac's `Models/Wire.swift` (same names; string unions are
`String`, ms epochs `Double`).

## playbook.ts

The Workspace agent playbook (`/api/playbook`, docs/API.md), re-exported from `index.ts`: `PlaybookScope` (`global` |
`workspace`), `PlaybookOp` (`replace`, `set-section`, `append-rule`, `remove-rule`, `reset`, `undo`), `PlaybookChange` (one
history entry: full `before`/`after` text, null = no file; `undoneBy`), `PlaybookView` (`global`, `workspace` override,
`effective`, `defaultText`, `history`), `PlaybookEdit` (the `PUT` body; any op but `undo`) and `PlaybookEditResult`
(`{view, change, removed?}`). `ShephrdEvent` gained `playbook` `{workspaceId}`. Swift mirrors in `Wire.swift` (the app
decodes the `playbook` event as `.unknown` until it handles it).

Since the todo list: `ListItemFields` (`completedAt`, `archivedAt`, `progress`) on `Orchestrator` (it `extends` it) and on
`ClosedSession` (which also carries its last `plan`); optional `completedAt` on `Todo`, `Wave` and `ProjectPlan`, stamped by
the server. Mirrored in `Wire.swift` (`ItemProgress`, the same optional fields).

Since the feature/bug Sessions change: `WorkKind` (`feature` | `bug`) on `SessionInfo.kind` and `RequestRecord.kind`; `SessionInfo.inTab` for Sessions that are a tab in their Workspace; `Routine` (routines.ts). Mirrored in `mac/…/Models/Wire.swift` (`WorkKind`, `SessionInfo`, `RequestRecord`); `Routine` has no Swift mirror yet since the app doesn't read it.

`AttentionPr` is also the PR status the app's chat PR cards and chips read (`GET /prs`). Optional fields added for them:
`RepoPr` (a PR of the repo no Session here raised, open or merged / closed in the last 14 days: `WorkspacePrs.repoPrs`, and `pr_list`'s rows; author, draft, checks, mergeable, reviewDecision, ready/blocker, head, createdAt, mergedAt / closedAt) and `SessionPr` / `WorkspacePrs` (`GET /workspaces/:id/pull-requests`; `repoPrs` and `repoPrsPending` optional): the Pull requests list on the Mac's right column and the iPhone's Todo page — an `AttentionPr`-shaped PR (`state`, `checks`) with `ready` / `blocker`, the raising `session` and `worker`, `mergedAt`. Swift mirrors: `SessionPr`, `RepoPr`, `WorkspacePrs` (`repoPrs` optional, so a list from an older server still decodes) in `Wire.swift`. Both rows also carry optional `reviewDecision` / `mergeable` / `mergeState` / `base` / `headSha`, `ctas` (`PrCta[]`: the row's in-place buttons) and `sweep` (`PrSweepLine`: what the PR-ready routine is doing). The PR row actions: `PrCtaId`, `PrCta` (`label`, `primary`, `confirm`, `disabled`), `PrCtaPrefs`, `PrActionRequest` / `PrActionResult`, `PrRefreshResult` (docs/API.md "PR actions"); Swift mirrors in `Wire.swift` (`PrCtaId` is a `LenientEnum`, so a newer button decodes as `.unknown`; `PrCtaPrefsResult` for `PUT …/ctas`). `Reminder.builtin` is `health` or `pr-ready` (the PR-ready check; Swift `ReminderBuiltin.prReady`). `AttentionFailureCode` has `changes-requested` (a review asked for changes: Address review). `AgentSessionRow` / `AgentSessionState` (`queued` / `running` / `blocked` / `needs-you` / `done` / `closed`) / `AgentSessionPr` (`Workspace.agentSessions`, `GET /workspaces/:id/agent-sessions`): the Session history, rows with `harness`, real `startedAt` and PR chips carrying the last read `state` / `checks` / `title`; Swift mirrors `AgentSessionRow` (`PR`), `AgentSessionState` (`needsYou = "needs-you"`).

`WorkspaceTodos` (`GET /workspaces/:id/todos`): the Workspace's combined todo list: `needsYou: WorkspaceTodoNeeds[]` (an open card as a row, `id` = `AttentionItem.id`) and `sessions: WorkspaceTodoGroup[]` (`items` / `done` as `WorkspaceTodoItem`, `prs` as `TodoPr`). Swift mirrors in `Wire.swift` (compiled into the iPhone app too).

`head` (the branch it merges from), `checkCounts` (`{passing, failing, pending}`, null without checks; `checks` summarises
it), and `updatedAt` (ms epoch). Mirrored in `mac/Sources/Shephrd/Models/Wire.swift`.

Live PR status on Needs-you cards: `AttentionPr.mergeState` (GitHub's `mergeStateStatus`; `DIRTY` counts as conflicts) and
`readAt` (when the server last read it). `AttentionPrStatus` (`{item}`, `GET /attention/pr-status?id=`: the card with its PR
read again, ≤ 15 s old), `AttentionMergeError` (`{error, detail, item}`, a refused or failed `POST /attention/merge`: one
plain line, `gh`'s words for Details only, the card read again), `AttentionFixProblem` (`conflicts` | `checks`) and
`AttentionFixResult` (`POST /attention/fix`). A card whose `mergeBlocker` is `merged` / `closed` always has `dismiss`. All
mirrored in `Wire.swift`.

Recovery: `AttentionRecovery` (`{id, status: fixing | waiting | needs-you | fixed, code: AttentionFailureCode, headline, reason,
tried, userAction, orchestratorId, sessionName, requestId, repo, attempts, startedAt, updatedAt, deadline}`, set as
`AttentionItem.recovery`), `AttentionItem.originWorkspaceId` (a cross-repo PR's card), `AttentionPr.headSha`, and the `attention`
event's `recovering` (docs/API.md "Agent recovery").

Snooze: `AttentionSnooze` (`{until, at}`, set as `AttentionItem.snooze` only on a card in the snoozed list),
`AttentionSnoozeRequest` (`POST /attention/snooze {id, until}`), `AttentionSnoozeResult` (`{ok, snooze}`), and the
`attention` event's optional `snoozed` (the snoozed cards) and `quiet` (ids you unsnoozed yourself: no notification).
Cleared: `AttentionCleared` (`{id, workspaceId, kind, title, label, reason, supersededBy?, note?, prs, orchestratorId, requestId, at}`): a card
the server took off by itself (`merged` / `closed` PRs, an ended request, a feedback card whose fix landed or that was `triaged` invalid,
`superseded` by a newer card, whose id is `supersededBy`, or `resolved` by the Workspace agent's `resolve_card`, its reason in `note`), sent as the `attention` event's optional `cleared`
(newest first) and by `GET /workspaces/:id/attention/cleared`.
Mirrored in `Wire.swift` and the iPhone's models.

Session todos (docs/API.md "Session todo lists"), in `shephrd.ts`: `SessionTodo` (`id`, `title`, `status` `SessionTodoStatus` = `pending` | `in_progress` | `done` | `declined`, `declinedReason`, `parentId`, `addedBy` `SessionTodoAuthor`, `log` of `SessionTodoLog`, timestamps) and `Orchestrator.todos?`. Mirrored in `Wire.swift` (`SessionTodo`).

Reminders + Session health check: `ReminderSchedule` (`once` `{at}` | `every` `{everyMs}` | `cron` `{expr}`, discriminated by
`kind`), `Reminder` (a time-triggered check-in; `builtin: 'health'` is the per-Workspace Session health check), and
`ScheduledItems` (`{reminders, routines}`, what `GET /workspaces/:id/scheduled` returns), in `shephrd.ts` next to `Routine`.

Long-term memory (server `memory/`): `MemoryKind` (raw events `request` | `report` | `pr` | `plan` | `reply` | `note`, and
the distilled durable kinds `preference` | `decision` | `fact` | `outcome`) and `MemoryHit` (`GET /recall`, `/mcp/recall`,
the `recall` tools; `score` is relevance × recency × importance, optional `importance` 0–1). No Swift mirror of `MemoryHit`:
the apps don't read it. Settings → Memory reads `MemoryEntry` / `MemoryPage` (`GET /memory`) and `MemoryDeleteResult`
(`DELETE /memory/:id`), mirrored in `Models/Memory.swift` with `MemoryKind`.
`Workspace.scheduled: ScheduledItems` (index.ts) is always present (`{reminders: [], routines: []}` from `herdr/model.ts`)
and filled by `Fleet`'s `scheduled` hook, like `closedSessions`. All four, `Routine` included, now have Swift mirrors in
`Wire.swift`.

## workspaces.ts

`KnownWorkspace` `{root, name, lastSeenAt}`, `KnownWorkspaces` `{known, home}`, `OpenWorkspaceRequest` `{root}` or `{repoUrl, parentDir}` (exclusive union),
`OpenWorkspaceResult` `{workspaceId, root}`: opening a Workspace on an existing repo or cloning a network URL first (`GET /workspaces/known`,
`POST /workspaces`; docs/API.md). Swift mirrors are in `mac/Sources/Shephrd/Models/Wire.swift`, also used by `mobile/`.

Cloud Sessions: `SessionInfo.cloud?: CloudSessionInfo` (`{box, provider: 'instabox'}`, set from the `shephrd_runner=cloud` /
`shephrd_box` pane stamps) and `SessionRunner` (`local` | `cloud`, the Workspace agent's `spawn_session` `runner`).
`CloudSessionInfo.link?: CloudLink` (`{state: CloudLinkState, detail, canReconnect, since, attempt?, nextAt?, canReset?}`, `canReset`: offer Reset tab, `reconnect?fresh=1`; states `reconnecting`,
`paused`, `deleted`, `detached`) is set while the tab is not attached to its box (server `cloud/reattach.ts`).
Swift mirrors: `CloudSessionInfo` and `CloudLink` in `mac/Sources/Shephrd/Models/Wire.swift`.

The cloud return channel (`cloud.ts`): `CloudCall` (`{id, v, ts, kind: 'call', tool, args}`, one outbox line) and
`CloudReply` (`{id, v, ok, status, result?, error?}`, the box's `~/.shephrd/inbox/<id>.json`), plus the value
`OUTBOX_PROTOCOL_VERSION` (exported as a value from `index.ts`; the plugin's `cloud-call.mjs` mirrors it). Only the
server and the box read them: no Swift mirror.

Session outcomes (docs/API.md "Session outcomes"), types in `shephrd.ts`: `SessionOutcome` (`pr` | `plan` | `ops` |
`answer`; on `SessionInfo.outcome` from the `shephrd_outcome` stamp and on `RequestRecord.outcome`), `OutcomeDelivery`
(a plan/ops/answer result: `summary` plus `artifactId` / `path` / `link` / `details` / `command`, on
`RequestRecord.delivery` and `AttentionItem.delivery`), `OutcomeDecisionKind` / `OutcomeDecision` (the user's call, on
`RequestRecord.decision`) and `OutcomeDecisionRequest` (`POST /attention/outcome`). `AttentionItem.kind` gains `plan`,
`ops` and `answer`, and its `actions` the decisions. Values in `outcomes.ts` (exported as values from `index.ts`, since
`shephrd.ts` is `export type *`): `SESSION_OUTCOMES`, `OUTCOME_DECISIONS` (which decisions each outcome offers, in
button order) and `sessionOutcome(v)` (anything unknown or absent is `pr`). Swift mirrors: `SessionOutcome`,
`OutcomeDelivery`, `OutcomeDecisionKind`, `OutcomeDecision` and the new fields in `Wire.swift` (shared with `mobile/`).

Chat attachments (docs/API.md "Chat attachments"): `UploadedImage` (`POST /api/workspaces/:id/uploads`: `id`, `path`,
`url`, `contentType`, `bytes`, `width`, `height`; also a `text/plain` paste, with an empty `url` and no size) and
`WorkspaceAgentMessageRequest` (`{text, attachments?, clientId?, canvasChips?}`: `clientId` is the app's id for the message, the
same on Retry) and `MessageSendResult` (`{ok, duplicate?}`: the server already had that `clientId`). Swift
mirrors in `Wire.swift`.

Media (docs/API.md "Media on cards"): `AttentionMedia` (`kind` image | video, `url` remote or same-origin, `caption`,
`width`, `height`, `source` report | pr | artifact) on `AttentionItem.media`, `RequestRecord.media` and
`OutcomeDelivery.media`, and `MediaInput` (a `report_to_workspace` `media` entry: `path` or `url`). Swift mirror:
`AttentionMedia` in `Wire.swift`. The decoder both apps use is `Models/MediaDecode.swift` (ImageIO, downscaled
thumbnails off the main thread).

Card text (docs/API.md "Card text"): `AttentionItem.headline` (the card's ≤ 2 short sentences) and `AttentionItem.check`
(the "⚠ Check" line), filled by server `card-text.ts`; the agent-written `OutcomeDelivery.headline`, `ChatCard.headline`
and `AskDecisionRequest.headline`. Swift mirrors in `Wire.swift`, plus `AttentionItem.cardHeadline` (headline, else the
summary's first sentence) and `cardDetails` (what goes under Details), which both apps use.

Chat cards (docs/API.md "Chat cards"), types in `shephrd.ts`: `ChatCard` (on `RequestRecord.chat` and
`AttentionItem.chat`: `kind` `answer` | `decision`, `question`, `refs`, `anchor`, and for a decision `choices`,
`context`, `chosen`, `supersededBy`: the card that replaced it), `ChatRef` (a PR, Session, artifact or link chip), `ChatAnchor` (the chat pane, time, the tab it was asked in (`orchestratorId`) and message a
card links back to), `ChatChoice` (a quick reply: `key`, `label`, `reply?`, `description?`, `recommended?`), `DecisionChoiceInput` (a choice as an agent sends it), `MessageDecision` (`ChatMessage.decision`: a decision's buttons under the message that asked it, `open` / `chosen`), `AttentionGroupEntry` (one answer folded
into `AttentionItem.group`), and the tool bodies `AnswerQuestionRequest` / `AskDecisionRequest` (`updates?`, `supersedes?`: open cards it replaces). One
card per piece of work (docs/API.md, server `card-dedupe.ts`): `CardDedupeResult` (what the card check did, in the tool
result: `outcome` `created` / `updated`, `superseded`, `related`, `answered`, `notes`, `result`) and `OpenCardSummary`
(`list_open_cards`, `GET /mcp/cards`; server-only, no Swift mirror). Swift mirrors in
`Wire.swift`: `ChatQuestion` (= `ChatCard`; Swift's `ChatCard` is the chat's inline card), `ChatCardRef` (= `ChatRef`;
Swift's `ChatRef` is a chat chip), `ChatAnchor`, `ChatChoice`, `MessageDecision` (with `reply(_:)`), `AttentionGroupEntry`, plus `AttentionItem.chatReply`.

The Merge quick action (docs/API.md `/attention/merge`): `AttentionItem.pr` is any card's PR (a PR card's, a Session's
blocked/done card's, or the first in-repo PR among a chat decision's or answer's `refs`), and `AttentionItem.mergeBlocker`
(set with a `pr`: null when `actions` has `merge`, else "draft" | "conflicts" | "checks failing" | "merged" | "closed",
shown as a muted chip). Swift mirror: `AttentionItem.mergeBlocker`, plus `canMerge` and `prLabel` ("#12").

## github.ts

Add a Workspace from GitHub (`/api/github/*`, docs/API.md "GitHub"): `GithubOwnerAccess`, `GithubOwner`, `GithubOwners`
(`status` signed-in | signed-out | no-gh), `GithubRepoWorkspace`, `GithubRepo`, `GithubRepoPage`, `GithubCloneRequest`,
`GithubCloneJob` (cloning | opening | done | failed). Swift mirrors in `mac/Sources/Shephrd/Models/Wire.swift`.

## figma.ts

Figma connection (docs/API.md "Figma"), re-exported from `index.ts`: `FigmaState`, `FigmaRateObserved`, `FigmaStatus`, `FigmaLink`, `ParseFigmaLinkRequest`, and (F2) `FigmaFile`, `FigmaPageRef`, `FigmaComponentRef`, `LinkFigmaFileRequest`, `ImportFigmaPageResult`, and (F3) `FigmaPageUpdate`, `UpdateFigmaFileResult` (+ `FigmaPageRef.contentHash`, `removed`). `canvases.ts` gains `CanvasSource` (`CanvasSummary.source?`) and `CANVAS_FIGMA_LIMITS` (20,000 nodes, 20 MB). The token is never in a type. Swift mirror: `mac/Sources/Shephrd/Models/FigmaWire.swift` (the Figma types) and `Wire.swift` (`CanvasSource`, `CanvasSummary.source`).

## canvases.ts

Design canvases (docs/API.md "Canvases"), re-exported from `index.ts` (values too): `CANVAS_SCHEMA_VERSION` (2), `CANVAS_SCHEMA_VERSIONS` ([1, 2]), `migrateScene` (v1 → v2, lossless, idempotent), `CanvasPage`/`CanvasStyle`/`CanvasVariable`, `CanvasNodePropsV2`/`CanvasPaint`/`CanvasEffect` (the v2 `props` vocabulary, never read by the server), `CANVAS_NODE_TYPES` / `CanvasNodeType`
(`FRAME`, `TEXT`, `IMAGE`, `RECT`, `VECTOR`, `GROUP`, `BOOLEAN`, `ELLIPSE`, `STAR`, `POLYGON`, `LINE`), `CANVAS_ID_PATTERN` (`cnv-` + 12 hex), `CANVAS_LIMITS`, `CanvasNode`, `CanvasScene`,
`CanvasSummary`, `Canvas` (summary + scene), `CreateCanvasRequest`, `SaveCanvasRequest` (`baseVersion` CAS), `RestoreCanvasRequest`, `CanvasConflict`
(the 409 body), `CanvasVersion`, `CanvasAsset`. Swift mirrors in `Models/Wire.swift` (`Canvas` is `DesignCanvas` there: SwiftUI has a `Canvas` view).

`CanvasChip` `{canvasId, version, nodeIds}`: a reference to part of a saved canvas version, sent as `canvasChips` on a message and resolved by the server (`server/src/canvases/resolve.ts`). Swift mirror: `mac/Sources/Shephrd/Models/CanvasChips.swift` (`CanvasChip`, and `ComposerChip` for the composer).

Canvas edit ops (`canvas-ops.ts`, re-exported from `index.ts`; Figma-like D2): `CanvasOp` (`add`/`remove`/`update`/`move`/`restore`), `CanvasNodePatch`, `CanvasRestoreEntry`, `ApplyCanvasOpsRequest`, `ApplyCanvasOpsResponse` (the 200 body), `CANVAS_OPS_MAX` (500), `CanvasOpError` (`opIndex`) and the pure `applyCanvasOps(scene, ops) → {scene, inverse}` (atomic, never mutates, `inverse` = undo). `index` is a position in `scene.nodes` after the op. Swift mirror: `Models/Wire.swift` (`CanvasOp`, `CanvasNodePatch`, `ApplyCanvasOpsRequest`/`Response`; hand-written, not yet compiled).

## artifacts.ts

Plan-page decisions (docs/API.md "Artifact bridge"): `ARTIFACT_DECISION_LIMITS` (the one value export: note 4000, 40 answers, text 2000), `ArtifactDecisionChoice` (`approve` | `request-changes`), `ArtifactDecisionAnswer`, `ArtifactDecisionRequest` (with the `planId` and `deliveredAt` of the state the user confirmed), `ArtifactDecisionState`, `ArtifactDecisionResult`. Swift mirrors in `Models/Wire.swift`.

HTML artifacts (docs/API.md "Artifacts"), re-exported from `index.ts`: `Artifact` (`id` `art-` + 12 hex, `workspaceId`,
`orchestratorId` (null for the Workspace agent), `ownerName`, `title`, `kind`, `format`, `summary`, `files`, `bytes`,
`version`, `createdAt`, `updatedAt`, `path` = `/api/artifacts/<id>/`), `ArtifactKind` (`report`, `plan`, `mockup`,
`dashboard`, `comparison`, `other`), `ArtifactFormat` (`html` | `markdown`), `PublishArtifactRequest` (the
`publish_artifact` body: `path` or `content`, `title`, `kind?`, `format?`, `summary?`, `id?` to republish, `cwd?`) and
`PublishArtifactResult`. `ShephrdEvent` gained `artifact` `{artifact}`. Quick actions (docs/API.md "Artifact quick
actions"): `ArtifactAction` (`label`, `prompt`; on `Artifact.suggestedActions` and `PublishArtifactRequest.suggestedActions`),
`ArtifactActionsSource` (`publisher` | `generated` | `none`), `ArtifactActions` (`GET /artifact-actions/:id`),
`RunArtifactActionRequest` / `RunArtifactActionResult` (`POST`). Swift mirrors: the same names in `Wire.swift`
(`ArtifactActionsSource.nothing` is the wire's `none`). Swift mirrors (`Artifact`, `ArtifactKind`,
`ArtifactFormat`, `ServerEvent.artifact`) are in `mac/…/Models/Wire.swift`, also compiled into `mobile/`.

Needs-you notifications (docs/API.md "Needs-you notifications"): `AttentionNotification` (`cardId`, `workspaceId`, `kind`,
`title`, `body`, `orchestratorId`, `at`) in `shephrd.ts`, and `ShephrdEvent` gained `notify` `{notification}`. Swift
mirrors: `AttentionNotification` and `ServerEvent.notify` in `Wire.swift`; `LanPush` / `LanPushRequest` in `Lan.swift`.

## ideas.ts

Ideas (docs/API.md "Ideas"), re-exported from `index.ts`: `IdeaItemId` (`research` | `prd` | `flows` | `screens` |
`landing` | `brand`, in that order; an idea made before Research and Landing page has only the other four), `IdeaItemStatus` (`todo` | `working` | `review` | `done` | `failed`; `done` ⇔ checked in IDEA.md), `IdeaProgress`,
`IdeaItem` (`id`, `label`, `status`, `files` idea-relative, `artifactId?`, `detail?`, `progress?`, `paneId?`, `media?`
image URLs under `/api/ideas/:id/files/`, `preview?` the step's visual-proof image URL: a doc step's diagram or summary card, the design-system sheet, else its first image; server `ideas/preview.ts`), `IdeaBrandOption` (`n` 1-based, `name`, `tagline`, `logoUrl`, `palette`),
`IdeaEstimate` (`logos`, `screens`, `images`, `secondsPerImage`, `usdPerImageApi`, `billing`: `chatgpt-plan` | `api-key`),
`Idea` (`id` = folder name (a note's `note-<8 hex>`), `name`, `pitch`, `root` (null for a note), `stage?` (`IdeaStage`:
`note` | `active` | `graduated`, #96), its `items` (six, or an older idea's four), `done` 0..`items.length`, `agentPaneId?`, `brandOptions?`,
`brandChoice?`, `estimate?`, `graduatedTo?` `{workspaceId, root, at}`, `createdAt`/`updatedAt` ISO), `NewIdeaRequest`
(`description`, `name?`, `attachments?`), `NewIdeaResult` (`idea`, `agentError?`), `StartIdeaAgentRequest` (`restart?`),
`StartIdeaAgentResult` (`paneId`, `tabId`, `started`), `NewIdeaNoteRequest` (`title`, `note?`) and
`UpdateIdeaNoteRequest` (`title?`, `note?`) for note ideas (#96), `GraduateIdeaPreview` (`destination`, `ready`, `reason`) and
`GraduateIdeaResult` (`idea`, `root`, `workspaceId`, `card`, `error`) for `GET`/`POST /api/ideas/:id/graduate`. Renaming: `RenameIdeaRequest` (`name`), `RenameIdeaResult` (`idea`, `previousName`, `tabsRenamed`, `tabError?`) and `IdeaNameSuggestion` (`name`, `source` `ai` | `heuristic`) for `POST /api/ideas/:id/rename` and `/suggest-name` (Swift: `mac/…/Models/IdeaRename.swift`). Archiving: `Idea.lastActivityAt?`, `Idea.archived?` (`IdeaArchive` `{at, reason}`, `IdeaArchiveReason`: `graduated` | `stale` | `manual`), `Idea.unarchivedAt?`, and `ArchiveIdeaRequest` (`archived`) for `POST /api/ideas/:id/archive`. `ServerEvent` gained `ideas` `{ideas: Idea[]}`. Swift mirrors:
`mac/…/Models/Ideas.swift` (same names; `IdeaPaletteColor`, `IdeaGraduation` for the inline objects) and
`ServerEvent.ideas` in `Wire.swift`, both compiled into `mobile/`. Tests: `mac/Tests/ShephrdTests/IdeaDecodingTests.swift`, `IdeaNotesTests.swift`, `IdeaArchiveTests.swift`.

## system.ts

The load guard (docs/API.md "Load guard", server `src/system/`), re-exported from `index.ts`: `LoadLevel` (`ok` |
`busy` | `overloaded`), `MemoryPressure`, `ThermalState` (`ProcessInfo.thermalState` names), `LoadThresholds` (the
policy's numbers; overridable in `<dataDir>/load-guard.json`), `PaneLoad` (heavy processes of one agent pane: `paneId`
from `HERDR_PANE_ID`, `agent`, `cpu`, `rssBytes`, `processes`), `QueuedSpawn`, `LocalSlots` / `SlotAgent` / `SlotQueueItem` / `SlotActionResult` / `SlotQueuedResult` (the hard local-agent limit, `SystemLoad.slots`, `GET /api/system/slots`), `OrphanProcess` (heavy work no live pane owns, `SystemLoad.orphans` and the
`system:orphan:<pgid>` card's `AttentionItem.orphan`), `OrphanStopResult` (`POST /api/system/orphans/stop`), `SystemLoad` (`GET /api/system/load` and
the SSE `load` event, added to `ShephrdEvent`), `LoadActionResult` (Pause all / Resume all) and `QueuedSpawnResult`
(what `spawn_session` / `start_project` return while overloaded). `AttentionItem.kind` gains `system` (the guard's
cards, scope `"system"`; an orphan card adds the action `stop`). Swift mirror: `mac/…/Models/SystemLoad.swift` (lenient decoding; compiled into
`mobile/` too), `ServerEvent.load` and `AttentionKind.system` in `Wire.swift`. Tests: `mac/Tests/ShephrdTests/SystemLoadDecodingTests.swift`.

## runner-policy.ts

The runner order from one source: `LOCAL_REASONS` (`local-only-secret`, `instabox-unavailable`, `instabox-at-capacity`, `user-asked`) and their text, `RUNNER_CODE_LABEL` / `RunnerCode` (the fixed code on `SessionInfo.runnerCode`, `ExecutionInfo.code`, `AgentSessionRow.runnerCode`), the guards and `runnerOrderText()`. `docs/API.md`, the plugin's tool text and the Swift `RunnerCodes.swift` are generated from it (`scripts/runner-docs.ts`).

## machines.ts

The Machines page (docs/API.md "Machines", server `src/machines/`), re-exported from `index.ts`: `MachineKind` (`server` |
`device` | `box` | `nomac` | `ssh`, the last reserved), `MachineStatus`, `MachineAction` (only actions with a route:
`revoke`, `stop`, `resume`, `delete`), `MachineActionRequest` / `MachineActionRefusal` (box stop / delete), `MachineCost` (always `estimated: true`), `MachineCaps` / `MachineCapacity` / `MachineHealth` (optional `caps`, `capacity`, `health` on `Machine`), `NEEDS` / `Need` (`spawn_session` `needs`), the per-kind blocks `MachineServerInfo`, `MachineDeviceInfo`,
`MachineBoxInfo` (`orphan`, `ownerSessionId`, `worker`), `MachineNomacInfo`, `Machine` and `MachineList` (`GET
/api/machines`: `machines`, `spend` for the whole Instabox account, `notes` for sources that couldn't be read). Swift mirror:
`mac/…/Models/Machines.swift` (lenient decoding). Tests: `mac/Tests/ShephrdTests/MachinesDecodingTests.swift`.

## migration.ts

Moving Workspaces between machines: `RepoIdentity`, `MigrationManifest` (format `shephrd-migration`, version 1: records per
table, ids, blobs, exclusions, `MigrationGit`, `MigrationHandoff`s), `MigrationInventory` / `MigrationInventoryProject`, `MigrationImportResult`, and the HTTP contract with its types: `MigrationStorage`, `MigrationEstimate`, `MigrationBlocker`, `MigrationExport` (`MigrationExportState`), `MigrationJobRequest`, `MigrationUpload` / `MigrationUploadRefused`, `MigrationJob` (`MigrationJobState`, `MigrationStep`, `MigrationProblem`, `MigrationAssist`), `MigrationReceipt`. Routes, states and limits: docs/API.md "Moving Workspaces". No credential
and no harness resume id. Swift mirror: `mac/Sources/Shephrd/Models/MachineMove.swift`.
`supervisor.ts`: The Supervisor's wire shapes: `SupervisorResponse` (`GET /supervisor`: the Workspace agent's `{agent, paneId, content}` plus `state` and `settings`), `SupervisorSettings` / `SUPERVISOR_DEFAULT_SETTINGS`, `SupervisorState`, the SSE `SupervisorEvent` (`type: 'supervisor'`), `SUPERVISOR_ID` / `SUPERVISOR_PANE_ID`. The Supervisor's own harness (in `shephrd.ts`): `SupervisorHarness`, `SupervisorHarnessStatus`, `SupervisorHarnessUpdate` (as the orchestrator's, without eve) and the optional `WorkspaceAgentState.warning`. Swift: `mac/…/Models/Supervisor.swift` (also in the phone). `PhoneSettings.supervisorWrites` and `ChatNotice.kind` `'supervisor'` ride along. `MessageSendResult.via?: 'supervisor'` (in `shephrd.ts`): a typed card reply was delivered to the Supervisor chat, not the card's agent (T6; optional, the Swift `MessageSendResult` does not mirror it yet).
`prodwatch.ts`: Prod watch's wire shapes (docs/adr/0007-prod-watch.md): `DataSourceKind`, `DataSourceStatus`, `DataSource` (+ `DataSourceConnection` `{via, ref}`: never a secret), `Anomaly` (+ `AnomalyState`, `AnomalyKind`, `AnomalySeverity`), `ProdWatchMode` (`off` / `detect-only` / `on`), `ProdWatchSettings` (+ `ProdWatchCaps`) / `PRODWATCH_DEFAULT_SETTINGS` (detect-only; 3 research Sessions a day, 3 cards per Workspace a day, 500 source calls a day), `ProdWatchBudget`, `ProdWatchState`, `ProdWatchResponse` (`GET /prodwatch`), `ConnectResult` (`POST /datasources/:id/connect`: `{source, connected, link?, secretRequests?}`, names only), and the SSE `ProdWatchEvent` (`type: 'prodwatch'`, in `ShephrdEvent`). Swift: `mac/…/Models/ProdWatch.swift` (also in the phone); the opaque `cursor` / `baseline` of a source are not mirrored.

## pull-requests.ts

The PR viewer's wire (docs/API.md "PR viewer"), re-exported from `index.ts` (`export type *`). `PullRequestDetail` (one PR
in full: header, `PrCheck[]`, `PrFile[]` with `patch` / `binary` / `tooLarge`, `PrThread[]` of `PrThreadComment` with
resolved and outdated state, `PrReview[]`, `PrIssueComment[]`, `PrSessionLink` (the Session that owns it: live, or closed
with `closedId`), `PrTruncated`, `viewer` / `viewerCanMerge`; times in ms epoch), `PullRequestDiffTooLarge` (the diff
route's 413). The writes: `PrCommentRequest`, `PrInlineCommentRequest` and `PrLineComment`, `PrReplyRequest`,
`PrReviewRequest` (`PrReviewEvent`), `PrMergeRequest` (`PrMergeMethod`) → `PrWriteResult<T>` `{posted, delivered}` with
`PrDelivery` (`session` / `workspace-agent` / null, `reopened`, `error`), `PrThreadState`, `PrMergeResult`. Swift mirrors with
the same names in `mac/…/Models/Wire.swift` (so the iPhone compiles them too); string unions are `String` there.

`agent-config.ts`: `AgentConfigReport` / `SessionConfigRow` (`GET /api/agent-config`, the Outdated banner's data) and `AgentConfigApply`; the Workspace agent's side is `AgentConfigState` in `shephrd.ts` (`WorkspaceAgentState.config`). Swift mirrors in `mac/.../Models/AgentConfig.swift`, same commit.

`RequestRecord.planFirst` (shared, Swift mirror `RequestRecord` in `Wire.swift`): triage added a plan-first step to a `pr` Session. Its `outcome` stays `pr`; the plan delivery is an intermediate approval and approving it never closes the Session.
