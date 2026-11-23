# STRUCTURE: mac

Native macOS app (SwiftUI, macOS 14+) over the Shephrd server. It shows each herdr Workspace with its Workspace agent
tab first (a chat with the headless Workspace agent the server runs, plus the "Needs you" stack) and one tab per Project
or Session, today's calendar of meetings with agents, and a voice mode for alignment interviews.
It is a Swift Package (`mac/Package.swift`, executable target `Shephrd`; one dependency, see below). It is built
with the Swift 6 toolchain in Swift 5 language mode: the app is main-actor UI code, and strict Sendable checking added
noise without catching real bugs.

The app is a client only. Every fact comes from `docs/API.md` and the wire types in `packages/shared/src`. When the
server adds a field, mirror it in `Models/Wire.swift`.

## Data flow

```
launch ──GET /api/state──▶ AppStore.loadState() ──▶ state, self-check
       ──GET /api/events (SSE)──▶ EventStream (reconnects 1 s → 15 s) ──raw `data:` JSON──▶ AppStore.receive()
                                                         │ decode ServerEvent; any failure → stderr + decodeFailures
                                                         ▼
               state → FleetState (+ Coverage.check, debounced audit) · messages → transcripts[pane] (upsert by id)
               plan → plans[orch] · meetings → meetings · alignment → alignments[id]
Workspace agent: GET /workspaces/:id/agent (pane `agent:<id>`) · POST …/agent/messages (the first message starts it)
       SSE `workspace-agent` → workspaceAgents[ws] · `messages` for `agent:<id>` → transcripts · …/agent/approval · …/interrupt
Needs you: GET /workspaces/:id/attention, SSE `attention` → attention[ws] (current card kept by id)
       dismiss / merge (/attention/*) · options → …/agent/approval or /agents/:pane/prompt/answer · Reply → "Re: …" to the agent
every 30 s and 2 s after a `state` ──GET /api/audit──▶ AuditReport ──▶ sidebar coverage indicator
views ──@Environment(AppStore)──▶ read derived state; actions call APIClient (writes send `X-Shephrd: 1`)
blocked agent ──GET /agents/:pane/prompt (poll while parsing)──▶ PromptCard at the end of the thread
            ──click / free text──▶ POST /agents/:pane/prompt/answer {optionIndex|text, expect} ──409──▶ re-read the prompt
links: text / tool rows / todos ──shephrd://…──▶ OpenURLAction ──▶ AppStore.open(url) ◀── onOpenURL (herdr plugin)
voice mode: alignment.current ──▶ VoiceController: AVSpeechSynthesizer speaks ──▶ SFSpeechRecognizer + AVAudioEngine
            listen ──1.6 s of silence──▶ POST /alignments/:id/answer ──▶ next `alignment` event
```

## Files

| File | Purpose |
|---|---|
| `Package.swift` | SwiftPM manifest: one executable target, macOS 14, Swift 5 language mode. |
| `Makefile` | `make build` (`swift build`), `make app` (bundle), `make run` (bundle, then open it with `--demo`), `make run-live`, `make clean`. |
| `scripts/bundle.sh` | Release build, then assembles `build/Shephrd.app` with an Info.plist that has `NSMicrophoneUsageDescription`, `NSSpeechRecognitionUsageDescription` and local-networking ATS, then signs it ad hoc. Registers the `shephrd://` URL scheme (`CFBundleURLTypes`, then `lsregister`). |
| `scripts/verify-live.sh` | Live check: is the server up, build, `Shephrd --self-check`, launch the app live, window screenshot to `build/verify/<timestamp>.png`, grep the app log for decode failures, print the audit summary. Extra args go to the app (`--workspace wH --tab 3`). Exits non-zero on any failure. |
| `Sources/Shephrd/App/ShephrdApp.swift` | `@main`. Live by default; `--demo` / `SHEPHRD_DEMO=1` loads fixtures; `--self-check` runs headless. Hidden title bar window (1440×900), ⌘K "Jump to Project…" and ⇧⌘B "Book Time…" commands. `AppDelegate` gives a bare binary a Dock icon and focus. |
| `Sources/Shephrd/App/SelfCheckRunner.swift` | `--self-check [--listen <s>]`: decodes `/state`, every agent's and Worker's `/content`, `/workers`, `/audit`, and `/events` for a few seconds; prints one JSON summary; exits 0 only when nothing failed to decode, the self-check has no mismatch, and the audit has no `missing`. |
| `Sources/Shephrd/Theme/Theme.swift` | The design tokens from Wonder ("Herdr Dashboard"): surfaces (`page`, `canvas`, `surface`, `raised`), `line` and `ink1…5` (white at increasing opacity), text colors, `accent`, `warning`, `ok`, `destructive`, radii 6/8/10/12, `font()` (system) and `mono()` (JetBrains Mono when installed, else SF Mono), and layout widths. |
| `Sources/Shephrd/Models/Wire.swift` | `Codable` mirrors of `index.ts` and `shephrd.ts`. Decoding is lenient: string unions use `LenientEnum` (an unknown value becomes `.unknown`), arrays use `@DefaultEmpty` (an absent key becomes `[]`), and nullable fields are optionals. `ServerEvent` is discriminated by `type` (unknown types become `.unknown`), `ChannelContent` by `mode`, and `PanePrompt` by `status`. Also holds the derived helpers `Orchestrator.displayName` / `labelTag` (strips `[blocked]`-style tags), and on `ProjectPlan`: `doneCount`, `runningCount`, `queuedCount`, `currentWave`. On `Alignment`: `current`, `answeredCount`, `total`. |
| `Sources/Shephrd/Models/RichUI.swift` | Mirrors of `rich-ui.ts` with `Ui`-prefixed names: `UiNode` (one case per catalog type with typed props, plus `.unknown(type:raw:)` for an unknown type or undecodable props, holding the node's JSON), `RichSegment` (`markdown`, `ui`, `invalid`, `pending`, `.unknown(kind:)`), `UiCell` (string, number as Double, bool, null, tags; `text` for display), and `LenientEnum` unions (`UiTone`, `UiColumnKind`, `UiRowMark`, `UiStatus`, …). Decoding never throws for content. `ChatMessage.rich` holds the segments. |
| `Sources/Shephrd/Models/Coverage.swift` | `AuditReport` (`GET /api/audit`). `Coverage.workspaceAgent(in:)` / `projects(in:)`, the one placement rule that both the UI and the check use. `Coverage.check(raw:decoded:decodeFailures:)` builds a `SelfCheck` that compares JSON counts, decoded counts and shown counts, and flags duplicates, dangling `workspaceAgentId` and tabs without agents. `DecodeDiagnostics` formats a `DecodingError` as `type=… keyPath=…: reason` and logs it to stderr. |
| `Sources/Shephrd/Networking/APIClient.swift` | async/await URLSession client, one method per route the app uses. Base URL is `SHEPHRD_URL`, else `http://127.0.0.1:$SHEPHRD_PORT/api` (default 4848). Every non-GET request sends `X-Shephrd: 1`. Decode errors come back as `APIError.decoding` with their keyPath. |
| `Sources/Shephrd/Networking/EventStream.swift` | SSE over `URLSession.bytes(for:)`. It hands each `data:` line to the store and reports `connecting` / `open` / `offline(reason, retryIn)`. |
| `Sources/Shephrd/Store/AppStore.swift` | `@Observable @MainActor` store. Holds server state (`state`, `transcripts`, `terminals`, `plans`, `meetings`, `alignments`, `prompts`, `workers`), coverage (`selfCheck`, `audit`, `decodeFailures`), and UI state (`selectedWorkspaceId`, `tabByWorkspace`, `chatPaneByOrchestrator`, `voice`, sheet flags, `toast`, optimistic `pending` messages, `archivedWorkspaceKeys`: Workspaces archived from the sidebar, keyed by root path and kept in UserDefaults; `send` to an archived Workspace's agent unarchives it. `isArchived` is that set or `isAutoArchived`: no agent running, nothing needs you, no attention items, no unread activity (`latestActivity` > `lastViewedAt`, set whenever you open or leave a Workspace), and not the open one. `unarchive` stamps `keptAt`, so the Workspace stays out until it has new activity). Every action lives here: `send`, `answerPrompt` (`/prompt/answer`, 409 → re-read; `answering` drives the spinner), `sendKeys` (raw keys only), `screen`, `focus`, `startWorkspaceAgent`, `startProject`, `book`, `join`, `startVoice`, `answer`, `setPaused`, `endVoice`. In demo mode actions change local state instead. Launch helpers `--workspace`, `--tab`, `--voice` and `--palette` are applied once after the first state. |
| `Sources/Shephrd/Store/Links.swift` | Inner links. `Links` builds `shephrd://workspace|orchestrator|agent|alignment|meeting/<id>` and `shephrd://file?path=&line=`, picks the editor (Settings: Automatic → VS Code `vscode://file/<path>:<line>`, then Cursor, else `open`), and holds the path/URL/@mention/PR patterns. `AppStore.open(_:)` routes every link (one that arrives before the first state is kept in `pendingURL`), `openAgent` opens a Lead/Co-located agent's tab or a Worker's sheet, `mentionTarget` resolves `@slug`/`@tabId`, and `linkified` turns text into markdown with clickable paths, URLs and mentions. `imagePaths(in:)` / `removingImagePaths` find pasted image paths (spaces allowed, file must exist; same rule as the server's `imagePathsIn`). |
| `Sources/Shephrd/Store/WorkspaceAgentStore.swift` | The headless Workspace agent, Needs you, and the ledger. `APIClient` routes: `workspaceAgent`, `sendToWorkspaceAgent` (60 s), `interruptWorkspaceAgent`, `answerWorkspaceAgent`, `attention`, `dismissAttention`, `mergeAttention`, `requests`. In `AppStore`: `agentPane(ws)` = `agent:<ws>` (so `send`/`loadContent` route there), `agentState`, `openWorkspaceAgent`, `loadAgent`, `sendToAgent`, `interruptAgent`, `answerApproval` (409 → reload), `attentionItems` / `setAttention` (keeps the current card by id; `hideOptimistically` hides a card the moment you answer or reply, and an `attention` list arriving 2 s or more later confirms it or brings it back), `pageAttention`, `dismiss`, `merge`, `answer(item, optionIndex)` (`approval` → `/agent/approval` with the `approval:` prefix stripped; `blocked` → `/prompt/answer`, with `expect` taken from the title after "<name>: "), `openAttention`, `closeSession` (asks the agent, so its Close check runs), `replyText`, `loadRequests`. |
| `Sources/Shephrd/Store/DemoData.swift` | `--demo` fixtures that copy the design's sample content (capacitr-app, Share links staging 6/11, Coinbase needs you, the meetings, the alignments), plus demo replies. `ChatCard` (`waiting`, `prd`, `todo`) is the inline-card model. |
| `Sources/Shephrd/Store/RichDemo.swift` | Rich UI fixtures as wire JSON, decoded with `RichSegment`'s own decoder: `example` (the Workspace agent's prod `rss_feeds` reply: BeforeAfter with marks filled as the server fills them, a Table, a Stat, a StatusList) and `gallery` (one of each component, an invalid and a pending block, an unknown node). `messages(at:)` adds the example turn to the demo Workspace agent chat. |
| `Sources/Shephrd/Voice/VoiceController.swift` | Speaks a new question (`AVSpeechSynthesizer`), then listens (`SFSpeechRecognizer` + `AVAudioEngine`). After 1.6 s of silence it calls `onAnswer`. It drives the orb state and the mic level, and refuses to open the mic outside the `.app` bundle, where the usage strings are missing. Demo mode simulates the orb with no audio. |
| `Sources/Shephrd/Views/RootView.swift` | Sidebar, tab strip, offline banner (`npm run dev`) and the selected tab. Presents the ⌘K palette, toasts, and the booking, Subagents and coverage sheets. `WindowDragArea` lets the window be dragged from the chrome. |
| `Sources/Shephrd/Views/Sidebar/SidebarView.swift` | "Today with agents" (`MeetingRow`: time or "Now", pips from the meeting's alignment, chips, the Join mic), "Book time with an agent", `WorkspaceRow` (right-click Archive / Unarchive), a collapsible "Archived" section, and `FleetSummary` with the `CoverageIndicator` ("All N agents shown" / "K agents not shown"). |
| `Sources/Shephrd/Views/Tabs/TabStripView.swift` | Workspace agent tab, then horizontally scrolling Project tabs (mark, name, `done/total` or "Draft", a 2 pt progress track), then "Jump to project ⌘K". |
| `Sources/Shephrd/Views/Workspace/NeedsYouView.swift` | "Needs you": `NeedsYouView` (one card at a time, "Nothing needs you" when empty, the confirm sheet "Squash-merge owner/repo#n?"), `NeedsYouCard` (header 1/N with ↑/↓, a ⋯ menu and ×; title, age, summary that starts a reply; option buttons for `approval`/`blocked`; footer with an open-tab icon, `DismissSplitButton` (Dismiss / Open session / Close session), Merge (lock, white pill) for `pr` with `merge`, Open for `done`), `PRMiniCard` (title, `repo#n`, +/−, author, `ChecksBadge`, draft/merged/conflicts), and `RequestsPopover` / `RequestRow` / `RequestStatusPill` (the ledger: status, text, session links, PR chips). |
| `Sources/Shephrd/Views/Workspace/WorkspaceSnapshot.swift` | `--render-workspace <id> <dir> [--demo]`: the whole tab (`workspace-<id>.png`) and every Needs-you card (`needs-you-<id>.png`) via `ImageRenderer`. |
| `Sources/Shephrd/Views/Workspace/WorkspaceAgentView.swift` | Tab 01: `WorkspaceHeader` ("N sessions · M working · K need you · agent status", where K scrolls to Needs you, plus the Requests popover), the `ChatView` on pane `agent:<id>` (the first message starts the agent; there is no start button), `WorkspaceRightColumn` (Needs you over the collapsible `ProjectsList`), `AgentStatusLabel`, `WorkspaceVoiceView`, `ProjectSummary`, `ProjectRow` (with a session's `BranchBadge`). |
| `Sources/Shephrd/Views/Project/ProjectView.swift` | Tab 02: `ProjectHeader` (status pill, label tag, branch, wave, agents running, started, PRs merged, Subagents, Open in herdr), `WaveProgress`, `AgentHeader` (with an agent switcher when a tab has several agents), chat or `ProjectVoiceColumn`, and `AgentsWorkersPanel`. |
| `Sources/Shephrd/Views/Project/TodosSection.swift` | Todos grouped by wave (merged waves start collapsed), `TodoRow`, `PullRequestsSection` (open PRs, then one collapsed "N merged in waves …" row), `FinalPRFooter` (root branch → main). |
| `Sources/Shephrd/Views/Chat/ChatView.swift` | One pane's chat (ovis-style): `NoTranscriptView` when there is no transcript, `TranscriptView`, trailing `ChatCard`s, the `PromptCard` when the agent is blocked, and the composer. While a question is open the composer says "Answer the question above": it is disabled, or with `freeText` it answers through `/prompt/answer`. Terminal-mode panes are re-read every 4 s until a transcript exists. Also `PRChip`, `ChatCardView`, `WaitingCard` (answers via `/prompt/answer`), `FlowRow`. For `agent:` panes: `WorkspaceAgentEmptyChat` (bot icon, "Ask for anything in <Workspace>", chips that fill the composer), `AgentActivityRow` (Working…/queued/Stop, or the error), `AgentApprovalCard` (question, mono detail, option buttons), and `ReplyBar` (reply mode, sent as `Re: <title> (<kind> <id>) — <text>`). The composer is disabled while a question is open. |
| `Sources/Shephrd/Views/Chat/Transcript.swift` | `ChatItem.build`: text turns plus `WorkBlock`s. Each run of tool calls between two texts becomes one block; tools on an assistant message follow its text, and a block runs until the next turn. `TranscriptView` (non-scrolling; also used by the Subagents sheet and `--render-chat`), `MessageView` (PR links in `prUrl` and in the text become chips; image paths in your messages become `ImagePreview` thumbnails — downsampled off the main thread, click opens the file — and are taken out of the bubble text), `MarkdownText` (markdown plus inner links via `AppStore.linkified`), `FileLink`. |
| `Sources/Shephrd/Views/Chat/SessionViews.swift` | `SessionChip` ("Started bug session …" / "Started feature session …" from the call's `kind`): the Workspace agent's `mcp__shephrd__spawn_session` / `send_to_session` / `read_session` / `close_session` as one-line chips ("Started session X · branch", linked to the tab by title or ref; the prompt or reason folded). `ReportRow`: `[report] Session "X" (tab, branch) …` drawn as "↳ X finished its turn", linked to the tab and expandable. `BranchBadge`. |
| `Sources/Shephrd/Views/Chat/WorkBlockView.swift` | "Worked for 2m 14s · 9 steps" (or "Working…" while live; the newest block opens while the agent works). `ToolStepView` draws each `ToolDetail` kind: shell (mono card, output folded), edit (`DiffView`), write, read, search, todos (checklist), agent (prompt folded), web, mcp. `state` is shown as pending (spinner) or error (red mark). `LineDiff` is an LCS line diff with 2 lines of context, and falls back to remove-all/add-all above a 250k-cell table. `Fold`. The environment keys `expandAllWork` and `renderingSnapshot` serve the off-screen renders. |
| `Sources/Shephrd/Views/Chat/PromptCard.swift` | `PromptCard`: the blocked agent's question in the thread, with one button per option (and its description), a free-text field, a spinner while sending, Esc, and "Show terminal". `TerminalDisclosure` shows the screen from content or `GET /screen`. `NoTranscriptView`: for claude/opencode it is an empty state ("Waiting for its first message", "Starting…"; the audit's `transcripts[pane] == pending`); for other harnesses the screen in a chat bubble. `TerminalBlock`. |
| `Sources/Shephrd/Views/Chat/ChatSnapshot.swift` | `--render-chat <paneId> <dir>`: loads live state, content, the prompt and the audit, and renders `chat-<pane>.png` (latest turns), `-expanded.png` (every block open) and `-tools.png` (the first real call of each detail kind) with `ImageRenderer`. No window, no screen capture. |
| `Sources/Shephrd/Views/Chat/RichUI/RichMessageView.swift` | `RichMessageView(segments:)`: an assistant message's `rich` segments in order (markdown → `MarkdownText`; ui → `RichNodeView` per node; invalid → the block as code plus a faint "Shown as text: <error>"; pending → `RichPendingView`, a dashed "Rendering…" skeleton). `RichNodeView` dispatches each `UiNode` case to its renderer and stops at depth 8. All text is selectable. `MessageView` uses it instead of `MarkdownText` when `message.rich` is non-empty. |
| `Sources/Shephrd/Views/Chat/RichUI/RichTableView.swift` | `Table`: columns measured up front (`RichTableLayout`, no `Grid`, so it lays out the same in the lane, in a scroller and in `ImageRenderer`; capped at 280 pt per column), `ViewThatFits` between full-width and horizontal scroll, row marks (added green tint + `+`, removed red tint + strikethrough + `−`, changed `•` + amber cell fill and underline on the `changed` keys), fold after 12 rows ("Show all N rows"), copy menu and context menu (Markdown / CSV / TSV via `RichTableCopy`). `RichCellView` draws a cell by kind: `RichIdCell` (middle-truncated mono, click copies with a ✓), `RichBoolMark` (bool, `t`/`f`, `yes`/`no`), `RichTagChips` (`[..]` or `'{a,b}'`), number/date mono digits (numbers trailing), status dot + text. |
| `Sources/Shephrd/Views/Chat/RichUI/RichBeforeAfterView.swift` | `BeforeAfter`: one card, Before / After panes (stacked when a side has a table, else side by side when they fit), legend "+2 added · 1 changed · 1 removed" from the after table's marks; two tables with the same columns share one `RichTableLayout` so their columns line up. |
| `Sources/Shephrd/Views/Chat/RichUI/RichBlocks.swift` | `KeyValue` (`RichKeyValueList`, also used by `BeforeAfter` sides), `Stat` (big number, unit, delta coloured by sign, detail, tone), `StatusList` (`RichStatusStyle`: one icon, colour and word per status; pending/unconfirmed/warning/error/skipped also get a word tag), `Callout` (tone bar, icon, title, markdown), `Card`, `Row` (`FlowRow`), `Code` (copy button, one Text per line, `diff` tints +/− and dims hunk headers, `+n −m` stat, fold after 24 lines), `RichDiffStat` (`+1.2k −318`), `PRRef` (`PRChip` look + state + diff stat), `SessionRef` (bot icon, `BranchBadge`, status; opens the tab when `tabId` is known), `RichUnknownView` (faint dashed mono JSON). |
| `Sources/Shephrd/Views/Chat/RichUI/RichStyle.swift` | Shared: `UiTone.color` / `symbol`, `RichCell` (bool / tags parsing, `middleTruncated`, `statusColor` for free-form status words), `RichMeasure` (text widths), `RichClipboard`, `RichCopyButton`, `RichHScroll` (a horizontal `ScrollView`, or a clip under `renderingSnapshot` because `ImageRenderer` can't draw `NSScrollView`), `richBox()`, `RichHeader`. |
| `Sources/Shephrd/Views/Chat/RichUI/RichSnapshot.swift` | `--render-rich <dir>`: renders `RichDemo` off screen in the dark chat column: `rich-example.png` (the prod DB change reply in the thread), `rich-gallery.png` (every component) and `rich-NN-<type>.png` per gallery block. No window, no server. With `--messages <file.json>` it decodes a server-produced `ChatMessage[]` (e.g. `withRich` output) with the app's Codable mirrors and renders `<file>.png`: the end-to-end wire check. |
| `Sources/Shephrd/Views/Chat/Composer.swift` | Message box with mic and send. Typing `@` lists `Mentionable`s (todos with Workers, Co-located agents, Workers, or Projects from the Workspace tab); picking one sends to that pane. |
| `Sources/Shephrd/Views/Voice/OrbView.swift` | The voice orb, drawn by **Thinking Orbs** (SwiftPM `yogesharc/thinking-orbs` ≥ 0.1.2, MIT). Keeps the app's five voice states and maps each to a library look: listening → `using·record` (also swells ≤ 8% with mic level), composing → `reasoning`, searching → `searching`, connecting → `working·gyro`, breathing → `idle·blink` at 0.5×. Speed is fixed per state (it is part of the library's clock key; varying it would jump phase). Also `OrbStatesPanel` (the design's "Voice orb states" panel, `--orbs`) and `OrbSnapshot` (`--render-orbs <dir>`: three off-screen PNG frames via `ImageRenderer`, no window or screen capture). |
| `Sources/Shephrd/Views/Voice/VoiceViews.swift` | `VoiceStage` (orb, question, chips, "You, speaking", type-instead, mute/skip/End and save/keyboard), `QuestionProgress`, `AlignmentList`, `AlignmentPanel`. |
| `Sources/Shephrd/Views/Sheets/Sheets.swift` | `CommandPalette` (⌘K over every Project in every Workspace), `BookMeetingSheet` (agent, kind, title, time, duration, repeat, prompt → `POST /meetings`), `SubagentsSheet` (`/orchestrators/:id/workers`), `CoverageSheet` (audit `missing` and `notes`, self-check counts and mismatches, decode failures). |
| `Sources/Shephrd/Views/Components/Components.swift` | `Spinner`, `ProjectMark` / `ProjectMarkIcon` / `StatusDot`, `Pill`, `Pips`, `ThinProgress`, button styles (`QuietButtonStyle`, `PrimaryButtonStyle`, `RowButtonStyle`), `BotIcon`, and `Fmt` (relative times, clock, elapsed, plurals). |

## Key types

| Type | Meaning |
|---|---|
| `AppStore` | The single source of UI truth. Views read it through `@Environment(AppStore.self)` and call its actions; they never call `APIClient` directly. |
| `TabSelection` | `.workspaceAgent` or `.project(orchestratorId)`, kept per Workspace in `tabByWorkspace`. |
| `VoiceSession` | The interview on screen: `orchestratorId`, `alignmentId` (nil while `POST /alignments` is in flight), `topic`. |
| `ProjectMark` | running / needsYou / handedOff / review / done / draft / idle, derived from an Orchestrator and its plan. The server's `phase` decides when present; older servers fall back to statuses. Every status icon uses it: in tabs, `handedOff` is an arrow-in-circle and `review` a PR glyph. |
| `SessionPhase` | `Orchestrator.phase`: `needs-you`, `working`, `handed-off` (it was sent something and hasn't finished a turn since), `ready-for-review` or `idle`, decoded leniently. `ProjectSummary.phaseText` turns it into the subtitle prefix ("Working…", "Handed off · waiting for its next turn", "Ready for review · #n", where `AppStore.reviewPR` finds n from the plan or the ledger) in the Projects list and the Project header. |
| `ChatCard` | An inline card under a message. The live app derives `waiting` cards from Orchestrators that need you; `prd` and `todo` cards exist only in demo mode, because the wire has no card type yet. |
| `SelfCheck` / `AuditReport` | Coverage: what the app shows compared with what herdr has. `AuditReport.transcripts[pane]` is `ok`, `pending`, `missing` or `terminal`. |
| `ChatItem` / `WorkBlock` | A transcript as text turns, folded runs of tool calls, `report` rows and `session` chips. |
| `WorkspaceAgentState` / `AgentApproval` | The headless agent: `status` (`off`, `starting`, `idle`, `working`, `waiting`, `error`), `queued`, and the open `approval`. It is not a tab: its chat is the pane `agent:<workspaceId>`. |
| `SessionInfo` | `Orchestrator.session`: a Project the agent spawned in its own worktree (`branch`, `path`, `requestId`). It shows a branch badge in the tab strip, header and Projects list. |
| `AttentionItem` / `AttentionPr` | A Needs-you card: `approval`, `blocked`, `pr` or `done`, with `options` and `actions`. |
| `RequestRecord` | A ledger row: a request, its Sessions and PRs. |
| `ToolCall` / `ToolDetail` / `ToolState` | A tool call with its harness `id`, `state` and kind-specific `detail`. It decodes field by field, so a bad `detail` keeps the message. |
| `DecodeIssues` | Array elements that `@DefaultEmpty` skipped during the last decode. They are logged like failures, and the rest of the payload still applies. |

## Running

```bash
cd mac
swift build                                   # debug build
make app                                      # build/Shephrd.app
open build/Shephrd.app                        # live (server: `npm run dev` in the repo root)
open build/Shephrd.app --args --demo          # fixtures, no server
build/Shephrd.app/Contents/MacOS/Shephrd --self-check     # JSON coverage summary, exit 0/1
.build/debug/Shephrd --render-chat w13P:p1 build/render   # off-screen chat PNGs for one pane
.build/debug/Shephrd --render-workspace wH build/render    # off-screen Workspace agent tab + Needs-you cards (add --demo for fixtures)
.build/debug/Shephrd --render-rich build/render              # off-screen rich agent UI fixtures (example, gallery, one PNG per component)
.build/debug/Shephrd --render-rich build/render --messages msgs.json   # server-produced ChatMessage[] → <file>.png (wire check)
open 'shephrd://orchestrator/w13P:t1'                     # inner link from outside (bundle registers the scheme)
scripts/verify-live.sh --workspace wH --tab 3             # build + self-check + screenshot + audit
```

Screenshot helpers (live and demo): `--workspace <id or name>`, `--tab <n>` (n-th Project tab), `--voice` (enter a live
interview on the selected tab), `--palette`. Voice mode needs the bundled app, because `swift run` has no usage strings and
the mic stays off.

## Patterns

- **Lenient by default.** Add every new wire field as an optional, add arrays with `@DefaultEmpty … = []`, and add
  string unions as `LenientEnum` with an `unknown` case. Never let one odd field drop a whole `state`.
- **Nothing silently dropped.** Every decode goes through `AppStore.receive` / `loadState` / `report`, which log
  `type=… keyPath=…` to stderr and to `~/Library/Logs/Shephrd/decode.log` and count it. Arrays skip a bad element
  (`DecodeIssues`) instead of failing the payload. The coverage indicator turns warning-coloured on any failure.
- **One placement rule.** Use `Coverage.workspaceAgent(in:)` / `projects(in:)` (or the store's wrappers), so the
  self-check measures what the UI actually does.
- **The Workspace agent is a pane, not a tab.** Its chat is `agent:<workspaceId>`: `send`, `loadContent` and `messages`
  events route on that prefix, so `ChatView` and the self-check treat it like any agent. A legacy `workspaceAgentId`
  tab is an ordinary Project (`Coverage.projects` returns every Orchestrator).
- **Real data is messy.** Strip `[tag]` prefixes with `displayName`, let tabs scroll, show the chat, agents and Workers
  when `plan == nil`, switch between agents when a tab has more than one, and show terminal text for agents without
  a transcript.
- **Chat, not terminal.** Claude Code / OpenCode panes never show a raw terminal outside "Show terminal". A blocked
  agent's question is a `PromptCard` in the thread, answered through `/prompt/answer` (never digits through `/keys`:
  many menus aren't numbered). `/keys` is only for raw controls such as Esc.
- **Every link goes through `AppStore.open`.** Use `Links.*` URLs in `Text` links or call `store.open`, so file paths,
  mentions, todos, Workers and `shephrd://` from outside all route one way.
- **Verify off screen.** Render views with `ImageRenderer` (`--render-chat`, `--render-orbs`, `--render-rich`). AppKit-backed views (`ScrollView`, `Menu`, `TextField`) don't render there: check `renderingSnapshot` and draw a plain stand-in. Never capture the full
  screen; window-ID captures only when the Shephrd window is identified for certain.
- **Tokens only.** Colors, radii and fonts come from `Theme`. Don't write literals in views.
- **Demo parity.** Every action has a demo branch in `AppStore`, so the UI can be clicked through without a server.
  Keep `DemoData` in step with the design file.

## Dependencies

One: [Thinking Orbs](https://github.com/yogesharc/thinking-orbs) (MIT) for the voice orb. Everything else is the SDK.

- `Views/Workspace/WorkspaceAgentView.swift` › `ClosedSessionsList`: "Closed · Reopen any" under Projects in the right column (expanded state in `closedSessionsExpanded`), from `Workspace.closedSessions`; Reopen calls `APIClient.reopenClosed(id:)` → `POST closed-sessions/:id/reopen`. Also rendered by `WorkspaceSnapshot`.
