# STRUCTURE: mac

Native macOS app (SwiftUI, macOS 14+) over the Shephrd server. It shows each herdr Workspace with its Workspace agent
tab first (a chat with the headless Workspace agent the server runs, plus the "Needs you" stack) and one tab per Project
or Session, today's calendar of meetings with agents, and a voice mode for alignment interviews.
It is a Swift Package (`mac/Package.swift`, executable target `Shephrd`, test target `ShephrdTests`; one dependency, see below). It is built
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
chips: message text ──ChatRefs──▶ chatSegments ──▶ ChatTextView (Session chips → tab, PR chips → Needs-you card or GitHub)
PR cards: GET /prs?url= (≤ 1/min per URL) + every `attention` list's PRs ──▶ prStatus[url] ──▶ PRCard / chip popover
voice mode: alignment.current ──▶ VoiceController: AVSpeechSynthesizer speaks ──▶ SFSpeechRecognizer + AVAudioEngine
            listen ──1.6 s of silence──▶ POST /alignments/:id/answer ──▶ next `alignment` event
```

## Files

| File | Purpose |
|---|---|
| `Package.swift` | SwiftPM manifest: one executable target, macOS 14, Swift 5 language mode. |
| `Tests/ShephrdTests/` | `swift test`: `ChatRefsTests` (the reference parser, false positives included) and `ChatTextCopyTests` (chips copy as their labels). |
| `Makefile` | `make build` (`swift build`), `make app` (bundle), `make run` (bundle, then open it with `--demo`), `make run-live`, `make clean`. |
| `scripts/bundle.sh` | Release build, then assembles `build/Shephrd.app` with an Info.plist that has `NSMicrophoneUsageDescription`, `NSSpeechRecognitionUsageDescription` and local-networking ATS, then signs it ad hoc. Registers the `shephrd://` URL scheme (`CFBundleURLTypes`, then `lsregister`). |
| `scripts/verify-live.sh` | Live check: is the server up, build, `Shephrd --self-check`, launch the app live, window screenshot to `build/verify/<timestamp>.png`, grep the app log for decode failures, print the audit summary. Extra args go to the app (`--workspace wH --tab 3`). Exits non-zero on any failure. |
| `Sources/Shephrd/App/ShephrdApp.swift` | `@main`. Live by default; `--demo` / `SHEPHRD_DEMO=1` loads fixtures; `--self-check` runs headless. Hidden title bar window (1440×900), ⌘K "Jump to Project…" and ⇧⌘B "Book Time…" commands, and the "Navigate" menu (⌘↑/⌘↓ Previous/Next Workspace, ⌘←/⌘→ Previous/Next Tab, plus the ⌥⌘ set listed under "While Typing in the Composer"; an item at the end of its list is disabled). `AppDelegate` gives a bare binary a Dock icon and focus. |
| `Sources/Shephrd/App/SelfCheckRunner.swift` | `--self-check [--listen <s>]`: decodes `/state`, every agent's and Worker's `/content`, `/workers`, `/audit`, and `/events` for a few seconds; prints one JSON summary; exits 0 only when nothing failed to decode, the self-check has no mismatch, and the audit has no `missing`. |
| `Sources/Shephrd/Theme/Theme.swift` | The design tokens from Wonder ("Herdr Dashboard"): surfaces (`page`, `canvas`, `surface`, `raised`), `line` and `ink1…5` (white at increasing opacity), text colors, `accent`, `warning`, `ok`, `destructive`, `merged` (a merged PR's purple), radii 6/8/10/12, `font()` (system) and `mono()` (JetBrains Mono when installed, else SF Mono), and layout widths. |
| `Sources/Shephrd/Models/Wire.swift` | `Codable` mirrors of `index.ts` and `shephrd.ts`. Decoding is lenient: string unions use `LenientEnum` (an unknown value becomes `.unknown`), arrays use `@DefaultEmpty` (an absent key becomes `[]`), and nullable fields are optionals. `ServerEvent` is discriminated by `type` (unknown types become `.unknown`), `ChannelContent` by `mode`, and `PanePrompt` by `status`. Also holds the derived helpers `Orchestrator.displayName` / `labelTag` (strips `[blocked]`-style tags), and on `ProjectPlan`: `doneCount`, `runningCount`, `queuedCount`, `currentWave`. On `Alignment`: `current`, `answeredCount`, `total`. |
| `Sources/Shephrd/Models/Coverage.swift` | `AuditReport` (`GET /api/audit`). `Coverage.workspaceAgent(in:)` / `projects(in:)`, the one placement rule that both the UI and the check use. `Coverage.check(raw:decoded:decodeFailures:)` builds a `SelfCheck` that compares JSON counts, decoded counts and shown counts, and flags duplicates, dangling `workspaceAgentId` and tabs without agents. `DecodeDiagnostics` formats a `DecodingError` as `type=… keyPath=…: reason` and logs it to stderr. |
| `Sources/Shephrd/Networking/APIClient.swift` | async/await URLSession client, one method per route the app uses. Base URL is `SHEPHRD_URL`, else `http://127.0.0.1:$SHEPHRD_PORT/api` (default 4848). Every non-GET request sends `X-Shephrd: 1`. Decode errors come back as `APIError.decoding` with their keyPath. |
| `Sources/Shephrd/Networking/EventStream.swift` | SSE over `URLSession.bytes(for:)`. It hands each `data:` line to the store and reports `connecting` / `open` / `offline(reason, retryIn)`. |
| `Sources/Shephrd/Store/AppStore.swift` | `@Observable @MainActor` store. Holds server state (`state`, `transcripts`, `terminals`, `plans`, `meetings`, `alignments`, `prompts`, `workers`), coverage (`selfCheck`, `audit`, `decodeFailures`), and UI state (`selectedWorkspaceId`, `tabByWorkspace`, `chatPaneByOrchestrator`, `voice`, sheet flags, `toast`, optimistic `pending` messages, `archivedWorkspaceKeys`: Workspaces archived from the sidebar, keyed by root path and kept in UserDefaults; `send` to an archived Workspace's agent unarchives it. `isArchived` is that set or `isAutoArchived`: no agent running, nothing needs you, no attention items, no unread activity (`latestActivity` > `lastViewedAt`, set whenever you open or leave a Workspace), and not the open one. `unarchive` stamps `keptAt`, so the Workspace stays out until it has new activity). Every action lives here: `send`, `answerPrompt` (`/prompt/answer`, 409 → re-read; `answering` drives the spinner), `sendKeys` (raw keys only), `screen`, `focus`, `startWorkspaceAgent`, `startProject`, `book`, `join`, `startVoice`, `answer`, `setPaused`, `endVoice`. In demo mode actions change local state instead. Launch helpers `--workspace`, `--tab`, `--voice` and `--palette` are applied once after the first state. |
| `Sources/Shephrd/Store/Navigation.swift` | Keyboard navigation and composer focus. `Navigation.adjacent(items, from:, by:)` is the pure next/previous rule (stops at the ends, no wrap; from outside the list it enters at the near end). On `AppStore`: `navigableWorkspaceIds` (the sidebar's Workspaces, Archived skipped), `navigableTabs` (Workspace agent tab, then Projects), `adjacentWorkspace` / `adjacentTab`, `stepWorkspace` / `stepTab`, and `navigate(arrow, force:)`: a ⌘-arrow navigates when no text field has focus or the composer is empty, otherwise it sends the arrow's usual text command (`moveToBeginningOfDocument:` …) to the field; ⌥⌘ (`force`) always navigates. `requestComposerFocus(force:)` bumps `composerFocusToken`; `isEditingElsewhere` holds focus back while an overlay or sheet is open or (unforced) another text field has focus. |
| `Sources/Shephrd/Store/Links.swift` | Inner links. `Links` builds `shephrd://workspace|orchestrator|agent|alignment|meeting/<id>` and `shephrd://file?path=&line=`, picks the editor (Settings: Automatic → VS Code `vscode://file/<path>:<line>`, then Cursor, else `open`), and holds the path/URL/@mention/PR patterns. `AppStore.open(_:)` routes every link (including `shephrd://pr?url=&workspace=&orchestrator=` → `openPR`: its Needs-you card, else GitHub, else its Project) (one that arrives before the first state is kept in `pendingURL`), `openAgent` opens a Lead/Co-located agent's tab or a Worker's sheet, `mentionTarget` resolves `@slug`/`@tabId`, `applyLinks` links paths, URLs and mentions in markdown-parsed text (outside chips), and `linkified` flattens `chatSegments` into one AttributedString (chips as tinted runs). `imagePaths(in:)` / `removingImagePaths` find pasted image paths (spaces allowed, file must exist; same rule as the server's `imagePathsIn`). |
| `Sources/Shephrd/Store/WorkspaceAgentStore.swift` | The headless Workspace agent, Needs you, and the ledger. `APIClient` routes: `workspaceAgent`, `sendToWorkspaceAgent` (60 s), `interruptWorkspaceAgent`, `answerWorkspaceAgent`, `attention`, `dismissAttention`, `mergeAttention`, `requests`. In `AppStore`: `agentPane(ws)` = `agent:<ws>` (so `send`/`loadContent` route there), `agentState`, `openWorkspaceAgent`, `loadAgent`, `sendToAgent`, `interruptAgent`, `answerApproval` (409 → reload), `attentionItems` / `setAttention` (keeps the current card by id; `hideOptimistically` hides a card the moment you answer or reply, and an `attention` list arriving 2 s or more later confirms it or brings it back), `pageAttention`, `dismiss`, `merge`, `answer(item, optionIndex)` (`approval` → `/agent/approval` with the `approval:` prefix stripped; `blocked` → `/prompt/answer`, with `expect` taken from the title after "<name>: "), `openAttention`, `closeSession` (asks the agent, so its Close check runs), `replyText`, `loadRequests`. |
| `Sources/Shephrd/Store/DemoData.swift` | `--demo` fixtures that copy the design's sample content (capacitr-app, Share links staging 6/11, Coinbase needs you, the meetings, the alignments), plus demo replies. `ChatCard` (`waiting`, `prd`, `todo`) is the inline-card model. |
| `Sources/Shephrd/Voice/VoiceController.swift` | Speaks a new question (`AVSpeechSynthesizer`), then listens (`SFSpeechRecognizer` + `AVAudioEngine`). After 1.6 s of silence it calls `onAnswer`. It drives the orb state and the mic level, and refuses to open the mic outside the `.app` bundle, where the usage strings are missing. Demo mode simulates the orb with no audio. |
| `Sources/Shephrd/Views/RootView.swift` | Sidebar, tab strip, offline banner (`npm run dev`) and the selected tab. Presents the ⌘K palette, toasts, and the booking, Subagents and coverage sheets. `WindowDragArea` lets the window be dragged from the chrome. |
| `Sources/Shephrd/Views/Sidebar/SidebarView.swift` | "Today with agents" (`MeetingRow`: time or "Now", pips from the meeting's alignment, chips, the Join mic), "Book time with an agent", `WorkspaceRow` (right-click Archive / Unarchive), a collapsible "Archived" section, and `FleetSummary` with the `CoverageIndicator` ("All N agents shown" / "K agents not shown"). |
| `Sources/Shephrd/Views/Tabs/TabStripView.swift` | Workspace agent tab, then horizontally scrolling Project tabs (mark, name, `done/total` or "Draft", a 2 pt progress track), then "Jump to project ⌘K". Each Project or Session tab has a × (`TabCloseButton`) that shows on hover and on the selected tab. It is overlaid outside the tab's own Button, so clicking it doesn't select the tab, and the tab keeps 16 pt for it so the title doesn't shift. The strip presents `CloseTabSheet` for `store.tabClose`. The pinned Workspace agent tab has no ×. |
| `Sources/Shephrd/Views/Tabs/CloseTabSheet.swift` | The confirmation before an active tab closes. It shows the reasons, then "What's left" (a spinner, then the AI summary, or after ~3 s or a failure a note that the facts are from git and herdr). The facts rows (branch, uncommitted, unpushed, live Workers, plan, agent) come from `ClosePreview.facts`. A line says what the offered close keeps, stops and drops. Buttons are Cancel (Esc) and either **Close (keep work)** when nothing would be lost (↩) or **Close & discard** (destructive) when it would. |
| `Sources/Shephrd/Views/Tabs/TabCloseSnapshot.swift` | `--render-tab-close <dir>` renders the demo fixtures off screen: `tab-hover.png`, `idle-close-before/after.png`, `confirm-loading/summary/facts-only.png` and `confirm-keep.png`. |
| `Sources/Shephrd/Store/TabClose.swift` | The tab close button's flow. `APIClient.closePreview` / `closeSession` call `/sessions/:id/close-preview` and `/close`. `AppStore.requestClose(id)` is used by × and by ⌘W (`CommandGroup(replacing: .saveItem)` in `ShephrdApp`, which closes the selected tab, not the window; it is disabled on the Workspace agent tab). The facts-only preview comes first. An idle tab closes at once. An active one opens the sheet and asks for the summary (`closeSummaryBudget` 3.2 s, then facts only). `confirmClose(discard:)` and `cancelClose()` drive the sheet. After a close the selection moves to the left neighbour and a toast says "Reopen it from Closed". A refused unconfirmed close (the tab became active) reopens the sheet. Demo mode builds the preview from the fixtures. |
| `Sources/Shephrd/Views/Workspace/NeedsYouView.swift` | "Needs you": `NeedsYouView` (one card at a time, "Nothing needs you" when empty, the confirm sheet "Squash-merge owner/repo#n?"), `NeedsYouCard` (header 1/N with ↑/↓, a ⋯ menu and ×; title, age, summary that starts a reply; option buttons for `approval`/`blocked`; footer with an open-tab icon, `DismissSplitButton` (Dismiss / Open session / Close session), Merge (lock, white pill) for `pr` with `merge`, Open for `done`), `PRMiniCard` (title, `repo#n`, +/−, author, `ChecksBadge` (with counts when known), draft/merged (purple)/conflicts), and `RequestsPopover` / `RequestRow` / `RequestStatusPill` (the ledger: status, text, session links, PR chips). |
| `Sources/Shephrd/Views/Workspace/WorkspaceSnapshot.swift` | `--render-workspace <id> <dir> [--demo]`: the whole tab (`workspace-<id>.png`) and every Needs-you card (`needs-you-<id>.png`) via `ImageRenderer`. |
| `Sources/Shephrd/Views/Workspace/WorkspaceAgentView.swift` | Tab 01: `WorkspaceHeader` ("N sessions · M working · K need you · agent status", where K scrolls to Needs you, plus the Requests popover), the `ChatView` on pane `agent:<id>` (the first message starts the agent; there is no start button), `WorkspaceRightColumn` (Needs you over the collapsible `ProjectsList`), `AgentStatusLabel`, `WorkspaceVoiceView`, `ProjectSummary`, `ProjectRow` (with a session's `BranchBadge`). |
| `Sources/Shephrd/Views/Project/ProjectView.swift` | Tab 02: `ProjectHeader` (status pill, label tag, branch, wave, agents running, started, PRs merged, Subagents, Open in herdr), `WaveProgress`, `AgentHeader` (with an agent switcher when a tab has several agents), chat or `ProjectVoiceColumn`, and `AgentsWorkersPanel`. |
| `Sources/Shephrd/Views/Project/TodosSection.swift` | Todos grouped by wave (merged waves start collapsed), `TodoRow`, `PullRequestsSection` (open PRs, then one collapsed "N merged in waves …" row), `FinalPRFooter` (root branch → main). |
| `Sources/Shephrd/Views/Chat/ChatView.swift` | One pane's chat (ovis-style): `NoTranscriptView` when there is no transcript, `TranscriptView`, trailing `ChatCard`s, the `PromptCard` when the agent is blocked, and the composer. While a question is open the composer says "Answer the question above": it is disabled, or with `freeText` it answers through `/prompt/answer`. Terminal-mode panes are re-read every 4 s until a transcript exists. Also `ChatCardView`, `WaitingCard` (answers via `/prompt/answer`), `FlowRow`. For `agent:` panes: `WorkspaceAgentEmptyChat` (bot icon, "Ask for anything in <Workspace>", chips that fill the composer), `AgentActivityRow` (Working…/queued/Stop, or the error), `AgentApprovalCard` (question, mono detail, option buttons), and `ReplyBar` (reply mode, sent as `Re: <title> (<kind> <id>) — <text>`). The composer is disabled while a question is open. |
| `Sources/Shephrd/Store/ChatRefs.swift` | Pure parser (tested in `Tests/ShephrdTests/ChatRefsTests.swift`): finds Session ids (`wH:tCC`), written Session names (one-word names only in brackets) and PR numbers (`#2532`, `PR #32`, `pull request #7`, `#2,508`) that a `ChatRefContext` resolves. A reference directly inside `()` or `[]` takes the brackets with it. Never inside inline code or markdown links (`codeRanges`, `linkRanges`), never `#fff`/`#12ab`, `##2`, `&#123;`, URL anchors or `#0…`. `formatted(2508)` → "2,508". |
| `Sources/Shephrd/Views/Chat/ChatChips.swift` | Resolves references into chips. `AppStore.knownPRs` (live `prStatus`, plans, Needs you, ledger, closed Sessions, PR links in the text), `contextRepo` (the Workspace's GitHub remote, so an explicit "PR #32" resolves even when unknown; a bare `#32` must be known), `chatSegments(text, workspaceId:)` → `[ChatSegment]` (`.text` / `.chip(ChatChip)`), `openPR`. `ChipStyle` (Session `ProjectMark` dot, or `ChipPRState` glyph), `ChipPalette` (merged is `Theme.merged`), `ChipText` (live: `ChatTextView`; off-screen renders: one `Text` drawn by `ChipTextRenderer`, macOS 15+). |
| `Sources/Shephrd/Views/Chat/ChatTextView.swift` | The message text in one TextKit view (`NSTextView`, TextKit 1), because SwiftUI's `textSelection` skips custom `TextRenderer`s. Chips are `ChipAttachment`s drawn by `ChipCell` (rounded, 1 px border, subtle fill, status dot or PR glyph, hover fill), so they never wrap inside. `ChatNSTextView`: pointing-hand cursor and hover, click → the chip's link through `openURL`, a PR chip hovered for 0.45 s opens an `NSPopover` with `PRPopoverContent`, and copy turns each chip into its label (`plain`). Sized with a scratch layout (`Coordinator.measure`) so sizing passes never touch the live container. |
| `Sources/Shephrd/Views/Chat/PRCard.swift` | One PR model for the chat card and the chip popover: `PRSummary` (`AppStore.prSummary(url:)`: live `prStatus` first, then plans and the ledger), `PRDetail` (title, `owner/repo #n`, `PRStateBadge` open/draft/merged (purple)/closed, `ChecksBadge` with counts, conflicts, review, `head → base`, +/−, author, updated ago), `MergeButton` (shared with Needs you), `PRCard` (Open on GitHub; Merge only when open, green, mergeable and a Needs-you item can merge it; re-reads every minute while on screen). `AppStore.refreshPRs` (`GET /prs`, at most once a minute per URL). |
| `Sources/Shephrd/Views/Chat/Transcript.swift` | `ChatItem.build`: text turns plus `WorkBlock`s. Each run of tool calls between two texts becomes one block; tools on an assistant message follow its text, and a block runs until the next turn. `TranscriptView` (non-scrolling; also used by the Subagents sheet and `--render-chat`), `MessageView` (PR links in `prUrl` and in the text become `PRCard`s; image paths in your messages become `ImagePreview` thumbnails — downsampled off the main thread, click opens the file — and are taken out of the bubble text), `MarkdownText` (markdown, inner links and Session/PR chips via `chatSegments` + `ChipText`; `workspaceId` picks the Workspace PR numbers resolve in), `FileLink`. |
| `Sources/Shephrd/Views/Chat/SessionViews.swift` | `SessionChip` ("Started bug session …" / "Started feature session …" from the call's `kind`): the Workspace agent's `mcp__shephrd__spawn_session` / `send_to_session` / `read_session` / `close_session` as one-line chips ("Started session X · branch", linked to the tab by title or ref; the prompt or reason folded). `ReportRow`: `[report] Session "X" (tab, branch) …` drawn as "↳ X finished its turn", linked to the tab and expandable. `BranchBadge`. |
| `Sources/Shephrd/Views/Chat/WorkBlockView.swift` | "Worked for 2m 14s · 9 steps" (or "Working…" while live; the newest block opens while the agent works). `ToolStepView` draws each `ToolDetail` kind: shell (mono card, output folded), edit (`DiffView`), write, read, search, todos (checklist), agent (prompt folded), web, mcp. `state` is shown as pending (spinner) or error (red mark). `LineDiff` is an LCS line diff with 2 lines of context, and falls back to remove-all/add-all above a 250k-cell table. `Fold`. The environment keys `expandAllWork` and `renderingSnapshot` serve the off-screen renders. |
| `Sources/Shephrd/Views/Chat/PromptCard.swift` | `PromptCard`: the blocked agent's question in the thread, with one button per option (and its description), a free-text field, a spinner while sending, Esc, and "Show terminal". `TerminalDisclosure` shows the screen from content or `GET /screen`. `NoTranscriptView`: for claude/opencode it is an empty state ("Waiting for its first message", "Starting…"; the audit's `transcripts[pane] == pending`); for other harnesses the screen in a chat bubble. `TerminalBlock`. |
| `Sources/Shephrd/Views/Chat/ChatSnapshot.swift` | `--render-chat <paneId> <dir>`: loads live state, content, the prompt and the audit, and renders `chat-<pane>.png` (latest turns), `-expanded.png` (every block open) and `-tools.png` (the first real call of each detail kind) with `ImageRenderer`. No window, no screen capture. |
| `Sources/Shephrd/Views/Chat/Composer.swift` | Message box with mic and send. Return sends; ⇧Return / ⌥Return insert a newline (`Composer.returnAction`); it grows to 8 lines, then scrolls. It takes keyboard focus on appear and whenever `composerFocusToken` changes (unless `isEditingElsewhere`), keeps it after a send, and mirrors its focus into `AppStore.composerFocused`. Typing `@` lists `Mentionable`s (todos with Workers, Co-located agents, Workers, or Projects from the Workspace tab); picking one sends to that pane. |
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
| `TabCloseRequest` | `AppStore.tabClose`: the close sheet on screen: tab, `ClosePreview`, `summaryLoading`, `closing`, `error`. |

## Running

```bash
cd mac
swift build                                   # debug build
swift test                                    # unit tests (Tests/ShephrdTests): navigation, ChatRefs parsers, copy
make app                                      # build/Shephrd.app
open build/Shephrd.app                        # live (server: `npm run dev` in the repo root)
open build/Shephrd.app --args --demo          # fixtures, no server
build/Shephrd.app/Contents/MacOS/Shephrd --self-check     # JSON coverage summary, exit 0/1
.build/debug/Shephrd --render-chat w13P:p1 build/render   # off-screen chat PNGs for one pane
.build/debug/Shephrd --render-workspace wH build/render    # off-screen Workspace agent tab + Needs-you cards (add --demo for fixtures)
open 'shephrd://orchestrator/w13P:t1'                     # inner link from outside (bundle registers the scheme)
scripts/verify-live.sh --workspace wH --tab 3             # build + self-check + screenshot + audit
.build/debug/Shephrd --render-tab-close build/render      # off-screen tab × and close sheet (demo fixtures)
```

Screenshot helpers (live and demo): `--workspace <id or name>`, `--tab <n>` (n-th Project tab), `--voice` (enter a live
interview on the selected tab), `--palette`. Voice mode needs the bundled app, because `swift run` has no usage strings and
the mic stays off.

## Keyboard and focus

The composer has keyboard focus whenever nothing else needs it. `RootView` asks for it (`requestComposerFocus`) when
the app becomes active (unforced: an active search or answer field keeps focus), and forced when you switch Workspace or tab or
close the palette, a sheet or the Requests popover. The `Navigate` menu's ⌘-arrows navigate when the composer is empty or no text
field has focus. With text in the composer they keep their text meaning, and ⌥⌘-arrows navigate. In any other text
field (⌘K, a prompt card's answer) they keep their text meaning. Unit tests: `cd mac && swift test`.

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
- **Verify off screen.** Render views with `ImageRenderer` (`--render-chat`, `--render-orbs`). Never capture the full
  screen; window-ID captures only when the Shephrd window is identified for certain.
- **Tokens only.** Colors, radii and fonts come from `Theme`. Don't write literals in views.
- **Demo parity.** Every action has a demo branch in `AppStore`, so the UI can be clicked through without a server.
  Keep `DemoData` in step with the design file.

## Dependencies

One: [Thinking Orbs](https://github.com/yogesharc/thinking-orbs) (MIT) for the voice orb. Everything else is the SDK.

- `Views/Workspace/WorkspaceAgentView.swift` › `ClosedSessionsList`: "Closed · Reopen any" under Projects in the right column (expanded state in `closedSessionsExpanded`), from `Workspace.closedSessions`; Reopen calls `APIClient.reopenClosed(id:)` → `POST closed-sessions/:id/reopen`. Also rendered by `WorkspaceSnapshot`.
