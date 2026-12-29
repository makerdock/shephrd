import AppKit
import Foundation
import Observation
import SwiftUI

/// Which tab of a Workspace is showing: its Workspace agent (always first) or one Project.
enum TabSelection: Hashable {
    case workspaceAgent
    case project(String)
    /// A closed Session's transcript, opened from the todo list (`ClosedSession.id`).
    case closed(String)
    /// A shell on the server's machine (`terminalSessions` key).
    case terminal(String)

    var isTerminal: Bool { if case .terminal = self { true } else { false } }
}

/// A voice interview in progress. `alignmentId` is nil while `POST /alignments` is in flight.
struct VoiceSession: Equatable {
    var orchestratorId: String
    var alignmentId: String?
    var topic: String
}

enum Connection: Equatable {
    case connecting
    case online
    case offline(reason: String)
    case demo
}

/// The one app-wide store. Holds the live `FleetState` from SSE, transcripts per pane, meetings, alignments
/// and UI selection, and performs every API call. In demo mode (`--demo` / `SHEPHRD_DEMO=1`) it is filled
/// from `DemoData` and actions mutate local state instead of calling the server.
@Observable
@MainActor
final class AppStore {
    let demo: Bool
    /// The servers this Mac can drive and which one is active (`Store/Connections.swift`).
    let connections: ConnectionStore
    /// The server this store talks to (`ServerConnection.id`). In the app the `StoreRegistry` keeps one store per server
    /// and never moves it (a window moves between stores instead); `switchServer(to:)` moves it in the off-screen harnesses.
    private(set) var serverId: String
    /// The app's registry of per-server stores (`Store/StoreRegistry.swift`), nil in harnesses and tests that build a store
    /// alone. Pairing and removing a server go through it, so every window on the server follows.
    @ObservationIgnored weak var registry: StoreRegistry?
    /// The active server's client. Swapped by `switchServer(to:)`; read it at call time, never keep a copy.
    private(set) var api: APIClient
    @ObservationIgnored private var stream: EventStream?
    /// Moves on every server switch: anything that finishes for an older generation is dropped.
    @ObservationIgnored private(set) var serverGeneration = 0

    // MARK: Server state
    var state: FleetState?
    var connection: Connection = .connecting
    /// Transcript messages by pane id, oldest first. Filled by `GET /agents/:id/content` and `messages` events.
    var transcripts: [String: [ChatMessage]] = [:]
    /// Per pane: where the loaded part of its chat starts (`ChatPaging.swift`).
    var transcriptPages: [String: TranscriptPage] = [:]
    /// Per pane: the session its loaded thread belongs to; a different one replaces the thread.
    @ObservationIgnored var transcriptSessions: [String: String] = [:]
    /// Panes with an older page in flight.
    var loadingOlder: Set<String> = []
    /// Panes whose last older page could not be read: the top of the chat offers Retry.
    var olderFailed: Set<String> = []
    /// Panes of the chats on screen (the one of each that loads it), read again when the event stream reconnects.
    @ObservationIgnored var openChats: Set<String> = []
    /// `messages` events of a pane's new session that came while its chat is being read again (`receiveMessages`).
    @ObservationIgnored var newSession: [String: [(String, [ChatMessage])]] = [:]
    /// Raw terminal text for panes without a structured transcript.
    var terminals: [String: String] = [:]
    /// Panes whose agent is gone and whose transcript the server could not read (`ChannelContent.offline`).
    var offlinePanes: Set<String> = []
    /// Latest plan per Orchestrator from `plan` events; overrides `Orchestrator.plan` until the next `state`.
    var plans: [String: ProjectPlan] = [:]
    var meetings: [Meeting] = []
    var alignments: [String: Alignment] = [:]
    /// Parsed approval prompts of blocked panes.
    var prompts: [String: PanePrompt] = [:]
    /// Panes whose prompt answer is in flight (the card shows a spinner).
    var answering: Set<String> = []
    /// Needs-you cards whose "Fix conflicts" / "Fix checks" is being sent (`AppStore.fix`), by card id.
    var fixing: Set<String> = []
    /// Hook-captured prompts (`PendingPrompt`) being answered, and those answered here, hidden until the state drops them.
    var answeringPrompts: Set<String> = []
    var answeredPrompts: Set<String> = []
    /// `request_secret` cards being saved or cancelled (the card shows a spinner); never holds a value.
    var savingSecrets: Set<String> = []
    @ObservationIgnored var answeredAt: [String: Date] = [:]
    var workers: [String: [WorkerContent]] = [:]
    /// Live PR status by URL (`GET /prs`, and every `attention` list's PRs): the chat's PR cards and chip popovers.
    var prStatus: [String: AttentionPr] = [:]
    /// When each `prStatus` entry was last read, so a card re-reads it at most once a minute.
    var prStatusAt: [String: Date] = [:]
    /// Per Workspace: its HTML artifacts, newest first (`GET /artifacts?workspace=`, then `artifact` events). `Artifacts.swift`.
    var artifacts: [String: [Artifact]] = [:]
    /// The artifact open in the in-app viewer sheet.
    var viewingArtifact: Artifact?
    /// The PR open in the in-app PR viewer (`Store/PRViewer.swift`, `Views/PullRequests/`), over the page like the artifact reader.
    var viewingPR: PRRef?
    /// The design canvas open in the in-app canvas viewer (`Store/Canvases.swift`, `Views/Canvas/`), over the page like the PR viewer.
    var viewingCanvas: CanvasRef?
    /// The Figma design workspace (`Store/Figma.swift`, `Views/Figma/`): Files grid, page tabs and the page's canvas, over the page area. The side chat stays.
    var viewingFigma: FigmaRef?
    /// Set by the open design view: runs its argument once the open pages' edits are stored, or after "Discard unsaved changes?"
    /// is answered. Every way out of the view (the sidebar, another reader, another file) goes through it.
    /// It gets `proceed` (run once the edits are stored or discarded) and `cancel` ("Keep editing": the navigation that asked is undone).
    @ObservationIgnored var figmaLeaveGuard: FigmaLeaveGuard?
    /// The selection when the design view opened; "Keep editing" after a sidebar navigation restores it (`restoreFigmaNavigation`).
    @ObservationIgnored var figmaBaseline: NavSnapshot?
    /// Per Workspace: its design canvases, newest first (`GET /workspaces/:id/canvases`). Absent until the first read.
    var canvases: [String: [CanvasSummary]] = [:]
    /// Per PR URL: the review, comment and replies written in its viewer and not sent yet (`PRReviewDraft`). Outlives the
    /// viewer, so closing it or a page change doesn't lose them.
    @ObservationIgnored var prDrafts: [String: PRReviewDraft] = [:]
    @ObservationIgnored var artifactsLoadedAt: [String: Date] = [:]
    /// The artifact `openArtifact` is reading the list for; a later open replaces it.
    @ObservationIgnored var openingArtifact: String?
    /// Per Workspace: the PRs its Sessions raised, open first (`GET /workspaces/:id/pull-requests`). `WorkspacePrs.swift`. Absent until the first read.
    var workspacePrs: [String: [SessionPr]] = [:]
    /// Per Workspace: the rest of the repo's PRs (other open, then recently merged or closed), from the same read (`WorkspacePrs.repoPrs`).
    var workspaceRepoPrs: [String: [RepoPr]] = [:]
    /// Per Workspace: how many quick re-reads were spent waiting for the server's first repo read (`repoPrsPending`).
    @ObservationIgnored var workspaceRepoPrsRetries: [String: Int] = [:]
    @ObservationIgnored var workspacePrsLoadedAt: [String: Date] = [:]
    /// Per PR URL: the row button running now (`runPrAction`), so the row shows it busy and takes no second click.
    var prActionsRunning: [String: PrCtaId] = [:]
    /// Workspaces whose PRs section refresh is running (`refreshPrs`): the header button spins and is disabled.
    var prsRefreshing: Set<String> = []
    /// Per PR URL: the pins and hides saved from this app (`setPrCtaPrefs`), so Customize shows them. The list itself sends none.
    var prCtaPrefs: [String: PrCtaPrefs] = [:]
    // MARK: Coverage
    /// The JSON of the latest `state` event, for the self-check's raw counts.
    @ObservationIgnored var lastStateJSON: Data?
    /// Raw counts per Workspace id, from the latest `state` and every `state-patch` since (`Coverage.rawPatchCounts`).
    @ObservationIgnored var rawWorkspaceCounts: [String: Counts]?
    // MARK: Chat chips
    /// What chat chips and links resolve against, and the segments made from it (`ChatChips.swift`).
    @ObservationIgnored let chipCache = ChipCache()
    /// Moves when `ChipContext` changes: the only thing chat text depends on (`chatSegments`).
    var chipEpoch = 0
    /// How many times `segments` parsed a message's markdown (a test reads it: a cache hit must not count).
    struct HeldMessages { var sessionId: String; var list: [ChatMessage] = []; var index: [String: Int] = [:] }
    @ObservationIgnored var heldMessages: [String: HeldMessages] = [:]
    @ObservationIgnored private var heldFlush: Task<Void, Never>?
    @ObservationIgnored private var lastMessageFlush = Date.distantPast
    /// How many times `merge` ran (a test reads it: a stream of events should cost few).
    @ObservationIgnored private(set) var mergeCount = 0
    @ObservationIgnored var markdownParses: Int { chipCache.parses }
    /// Moves once a minute, for relative times ("5m ago") in views that otherwise redraw only when their data changes.
    var minuteTick = 0
    @ObservationIgnored private var minuteTimer: Task<Void, Never>?
    var decodeFailures: [String] = []
    var decodeFailureCount = 0
    var selfCheck: SelfCheck?
    var audit: AuditReport?
    /// Why the audit couldn't be read (404 until the server has it), nil when it could.
    var auditProblem: String?
    var showCoverage = false
    @ObservationIgnored private var auditDebounce: Task<Void, Never>?
    @ObservationIgnored private var auditPoll: Task<Void, Never>?
    @ObservationIgnored private var launchArgsApplied = false
    /// The app opens on the Overview page once per connection (launch, and again after a reset such as a reconnect to
    /// another server). A deep link or launch argument that navigates afterwards wins: it clears `showOverview`.
    @ObservationIgnored private var openedOnOverview = false

    // MARK: Server setup (`SetupStore.swift`)
    /// What the server's machine has (`GET /setup`); nil until the first answer.
    var setup: SetupStatus?
    /// Whether the app may show, or the setup screen covers it. Demo mode has no server to set up.
    var setupGate: SetupGate = .checking
    /// How far the server is behind main (`GET /update`, `UpdateStore.swift`); nil while it can't say.
    var serverUpdate: UpdateStatus?
    /// The server is applying an update or restarting on it (`updateServer`).
    var serverUpdating = false
    /// Why the last server update didn't work.
    var serverUpdateProblem: String?
    /// What the server last said about itself on the stream (`server-lifecycle`): updating, or restarting. Nil when it
    /// said nothing or is back (`applyLifecycle`, UpdateStore.swift).
    var serverLifecycle: ServerLifecycle?
    /// Takes a `restarting` notice down when the server never comes back (`applyLifecycle`).
    @ObservationIgnored var lifecycleExpiry: Task<Void, Never>?

    // MARK: Version mismatch (`VersionMismatch.swift`)
    /// What the server works with; nil on one from before API levels.
    var serverApi: ApiCompat?
    /// Required routes the server doesn't have.
    var missingRoutes: Set<RequiredRoute> = []
    /// "Not now", for this server while the app runs.
    var mismatchDismissed = false

    // MARK: Headless Workspace agent, Needs you, ledger
    /// Per Workspace: the headless agent's state (from `state`, then `workspace-agent` events).
    var workspaceAgents: [String: WorkspaceAgentState] = [:]
    /// Sessions on an older agent config and the actions on them (Views/Sheets/AgentConfigViews.swift).
    let agentConfig = AgentConfigModel()
    /// Per Workspace: the Needs-you items, server-sorted (`GET /attention`, then `attention` events).
    var attention: [String: [AttentionItem]] = [:]
    /// Per Workspace: the snoozed Needs-you cards (SSE `attention` `snoozed`, `GET /attention/snoozed`), soonest first.
    var attentionSnoozed: [String: [AttentionItem]] = [:]
    /// Cards the server cleared by itself (merged PRs, ended requests), newest first, per Workspace (ClearedViews.swift).
    var attentionCleared: [String: [AttentionCleared]] = [:]
    /// Cards an agent is fixing, per Workspace (SSE `attention` `recovering`, RecoveryViews.swift): not in any count.
    var attentionRecovering: [String: [AttentionItem]] = [:]
    /// The load guard's reading (`GET /system/load`, then `load` events; `LoadStore.swift`). Nil until the first one.
    var systemLoad: SystemLoad? {
        // The sidebar reads only the local queue (`isBusy`): reading `systemLoad` itself would re-evaluate it on every
        // `load` event (4 a second), so the queue is kept apart and set only when it changes.
        didSet {
            let queue = systemLoad?.slots.queue ?? []
            if queue != slotQueue { slotQueue = queue }
        }
    }
    /// The launches waiting in the local queue (`systemLoad.slots.queue`).
    private(set) var slotQueue: [SlotQueueItem] = []
    /// The sidebar load popover (what is heavy, what is queued): a queued Session row in the chat opens it.
    var showLoadDetails = false
    /// Closed Sessions read one by one (`GET /closed-sessions/:id`): ones past the cap of `Workspace.closedSessions`.
    var fetchedClosed: [String: ClosedSession] = [:]
    /// Session records by id (`GET /session-records`), asked for by the chat's Session rows; see `SessionNames.swift`.
    var sessionRecords: [String: SessionRecord] = [:]
    /// Ids already asked for, so a row that scrolls in and out asks once.
    var sessionRecordsAsked: Set<String> = []
    /// Pause all / Resume all is in flight.
    var loadActionBusy = false
    @ObservationIgnored var thermalObserver: NSObjectProtocol?
    /// Per Workspace: the id of the Needs-you item on top of the stack (kept by id when the list changes).
    var attentionCurrent: [String: String] = [:]
    /// Items dismissed here, hidden until the server's next list drops them.
    var dismissedAttention: Set<String> = []
    /// Items answered or replied to here, hidden at once; an `attention` list arriving 2 s or more later decides
    /// (still listed → back, gone → confirmed).
    var optimisticHidden: [String: Date] = [:]
    /// Per Workspace: the request ledger (`GET /requests`).
    var requests: [String: [RequestRecord]] = [:]
    /// Per chat pane: the message or Needs-you item the composer is replying to (`startReply`, ReplyViews.swift).
    var replyDrafts: [String: ReplyDraft] = [:]
    /// Per chat pane: the message a chat card's "Show in chat" asked to scroll to (`ChatCardViews.swift`).
    /// Taken out once the chat has scrolled there.
    var chatFocus: [String: ChatFocus] = [:]
    /// Per chat pane: the id of the last message sent from here, which takes the chat to its end (`ChatScroll.swift`).
    var chatSent: [String: String] = [:]
    /// A choice picked under a chat message, by decision request id, until the server's copy shows it (`DecisionButtons`).
    var decisionPicks: [String: String] = [:]
    /// The Workspace agent's approval answer in flight.
    var answeringApproval: Set<String> = []
    /// What each chat's composer holds, unsent, by `Composer.draftKey`: the text (kept on disk too) and the attachments (this
    /// run only). The composer's own state is lost when its view is rebuilt; it reloads from here.
    @ObservationIgnored let drafts: ComposerDrafts
    @ObservationIgnored var composerAttachments: [String: AttachmentList] = [:]
    /// Text a suggestion chip puts in a pane's composer.
    var composerPrefill: [String: String] = [:]
    /// Bumped to scroll the Needs-you column into view (the header's "K need you").
    var focusNeedsYou = 0
    /// A notification click's landing (`Notifications.swift`): that Workspace's right column opens and scrolls to Needs
    /// you, and the card is outlined. Cleared after a moment, so a later visit to the tab doesn't do it again.
    var needsYouFocus: NeedsYouFocus?
    /// The tab close sheet (× / ⌘W on an active tab; `TabClose.swift`).
    var tabClose: TabCloseRequest?
    /// Per Workspace: its project standup for the Overview page (`GET /standups`, then `standups` events; `OverviewStore.swift`).
    var standups: [String: Standup] = [:]
    /// A `GET /standups` is in flight.
    var loadingStandups = false
    /// Workspaces whose own `GET /standups?workspaceId=` (the Workspace tab's Standup quick action) is in flight.
    var loadingStandupFor: Set<String> = []
    /// The Workspace whose Standup popover is open in its Workspace agent tab header (the header button, the
    /// sidebar row's context menu; `OverviewStore.swift`).
    var standupFor: String?
    /// What each agent has of its MCP servers and skills, by lead pane id or `workspace-agent:<workspaceId>`
    /// (`GET /agents/:paneId/capabilities`, then SSE `capabilities`; the chat-header chip, `AgentToolsChip.swift`).
    var agentCapabilities: [String: AgentCapabilities] = [:]
    /// The Skills registry (`GET /skills`, then SSE `skills`; `SkillsStore.swift`, Settings → Skills).
    var skillsOverview: SkillsOverview?
    /// The composer's `/` list per Workspace (`GET /workspaces/:id/composer-skills`; `ComposerSkillsStore.swift`), and when each was read.
    var composerSkills: [String: ComposerSkills] = [:]
    var composerSkillsReadAt: [String: Date] = [:]
    /// The Overview's Slack card (`GET /slack-summary`, then `slack-summary` events; `SlackSummaryStore.swift`).
    var slackSummary: SlackSummary?
    /// The Overview's subtab (`OverviewPage`); the Supervisor opens first.
    var overviewTab: OverviewTab = .supervisor
    /// The Supervisor's turn counters and settings (`GET /supervisor`, the SSE `supervisor` event; `SupervisorStore.swift`).
    var supervisorState: SupervisorState?
    var supervisorSettings: SupervisorSettings = .defaults
    /// Prod watch's sources, open anomalies and budget (the SSE `prodwatch` event; `GET /prodwatch` comes with the Settings pane).
    var prodWatchState: ProdWatchState?
    /// A `GET /slack-summary` or a Refresh is in flight.
    var loadingSlackSummary = false
    /// The Overview's Action items card (`GET /action-items`, then `action-items` events; `ActionItemsStore.swift`).
    var actionItems: ActionItemsSummary?
    var loadingActionItems = false
    /// The Wispr reader's loop and its last problem, if any (`WisprReader.swift`).
    var wisprReaderTask: Task<Void, Never>?
    var wisprReaderState: String?
    /// The main area shows the Overview page (the sidebar's first entry) instead of the selected Workspace.
    /// Every assignment is a navigation (the Overview, or back to a Workspace), so it also leaves an open idea page.
    var showOverview = false {
        didSet { selectedIdeaId = nil; showMachines = false }
    }
    /// The main area shows the Machines page (the sidebar header's server name, ⌘⇧M). Any navigation assigns
    /// `showOverview` or `selectedIdeaId`, which leaves it; `openMachines()` sets it last.
    var showMachines = false
    /// Every idea (`GET /ideas`, then the SSE `ideas` event re-sends the whole list; `IdeasStore.swift`).
    var ideas: [Idea] = []
    /// The idea whose page the main area shows (the sidebar's Ideas section), over the Overview and the Workspace.
    var selectedIdeaId: String? {
        didSet { if selectedIdeaId != nil { showMachines = false } }
    }
    /// The sidebar's tab (Workspaces | Ideas). Set it through `showSidebarTab(_:)`, which remembers it
    /// (`SidebarTabStore.swift`).
    var sidebarTab: SidebarTab = .workspaces

    /// Inline cards under chat messages, by message id. Demo mode only (the wire has no cards yet).
    var demoCards: [String: [ChatCard]] = [:]

    // MARK: UI state
    var selectedWorkspaceId: String? {
        // Leaving a Workspace and opening one both count as reading it.
        didSet {
            if oldValue != selectedWorkspaceId { markViewed(oldValue); markViewed(selectedWorkspaceId) }
            // However it was opened, it is now the most recent Workspace for ⌘K (`PaletteStore.swift`).
            if oldValue != selectedWorkspaceId { markVisited(selectedWorkspaceId) }
            // Moving to another Workspace (the sidebar, ⌘-arrows, a jump) leaves the Overview page.
            if oldValue != nil, oldValue != selectedWorkspaceId { showOverview = false }
        }
    }
    var tabByWorkspace: [String: TabSelection] = [:]
    /// Terminal tabs (Store/TerminalTabs.swift): the shells of each Workspace's tab strip, in order, by tab id.
    var terminalOrder: [String: [String]] = [:]
    var terminalSessions: [String: TerminalSession] = [:]
    /// Shells being closed on the server: not brought back as tabs by a reload meanwhile.
    @ObservationIgnored var terminalPending: Set<String> = []
    var voice: VoiceSession?
    /// Which agent's chat a Project tab shows, when its tab has several (Lead by default).
    var chatPaneByOrchestrator: [String: String] = [:]
    /// The right side chat panel's per-Workspace mount and focus token (`SideChat.swift`).
    @ObservationIgnored let sideChat = SideChatState()
    /// The todo a Session was opened from (todo list), highlighted in its Todos, by Orchestrator id (`SessionOpen.swift`).
    var highlightedTodo: [String: String] = [:]
    /// Bumped to put keyboard focus in the visible composer (`requestComposerFocus`, `Navigation.swift`).
    var composerFocusToken = 0
    /// Mirrors the composer's `@FocusState`, so ⌘-arrows and the focus guard know whether the composer is the field
    /// being typed into.
    @ObservationIgnored var composerFocused = false
    /// The last `requestComposerFocus` was a transition you made (see `force` there).
    @ObservationIgnored var composerFocusForced = false
    var showPalette = false
    var showBooking = false
    /// The Playbook sheet (Workspace header button, ⇧⌘P, `--playbook [workspace]`); `playbookOpenScope` is its first tab.
    var showPlaybook = false
    /// Help ▸ Keyboard Shortcuts (⌘/): `ShortcutsHelpSheet`.
    var showShortcuts = false
    var playbookOpenScope: PlaybookScope = .global
    /// `GET /playbook` results by Workspace id ("" is the global playbook alone).
    var playbooks: [String: PlaybookView] = [:]
    /// `--demo` only: the playbook files and history the demo actions edit (set by `DemoData.load`).
    @ObservationIgnored var demoPlaybook: DemoPlaybook?
    var subagentsFor: String?
    /// Sessions whose real terminal this window has open (Take over), by pane id. The view replaces the chat while one is open.
    var takeovers: [String: TakeoverSession] = [:]
    /// The Worker the Subagents sheet opens on (a todo or `shephrd://agent/<paneId>` link).
    var subagentSelection: String?
    /// A `shephrd://` URL that arrived before the first state.
    @ObservationIgnored var pendingURL: URL?
    var toast: String?
    /// The full-size image viewer over the window (`ChatMediaViewerOverlay`): a message's images and the one shown.
    var mediaViewer: ChatMediaViewerState?
    /// Workspace logos by their `logo.url` (which changes when a logo is refetched), loaded once each (`WorkspaceLogos.swift`).
    var logoImages: [String: NSImage] = [:]
    @ObservationIgnored var logoLoads: Set<String> = []
    /// The inline merge on PR cards (Needs you, chat): merging, merged or the error, by `AppStore.mergeKey`.
    var mergeProgress: [String: MergeProgress] = [:]
    /// A refused or failed merge's plain line and `gh`'s words (Details), by `AppStore.mergeKey`.
    var mergeFailures: [String: MergeFailure] = [:]
    /// When each card last asked for its PR's live status (`refreshCardPr`), by card id: at most every few seconds.
    @ObservationIgnored var prStatusAskedAt: [String: Date] = [:]
    /// Messages you sent that the transcript hasn't echoed yet, by pane.
    var pending: [String: [ChatMessage]] = [:]
    /// Pending messages to the Workspace agent that never came back in time (`confirmTimeout`): they show Retry and
    /// Dismiss (`PendingFailedRow`). By pending message id.
    var pendingFailed: Set<String> = []
    /// What each pending message's echo is recognized by, by pending message id.
    @ObservationIgnored var pendingSends: [String: PendingSend] = [:]
    /// The transcript's copies of messages sent from here: their bubble was already on screen, so it doesn't fade in again.
    @ObservationIgnored var echoes: Set<String> = []
    /// What a pending message to the Workspace agent sent (with any reply header), for Retry, by pending message id.
    @ObservationIgnored var pendingWire: [String: String] = [:]
    /// The canvas chips a pending message carries, for Retry (resent with the same id), by pending message id.
    var pendingChips: [String: [ComposerChip]] = [:]
    /// The chips of a message sent from here, by the id of its echo in the transcript (the echo's text holds the canvas dump, not the chips).
    var sentChips: [String: [ComposerChip]] = [:]
    /// Chips in the composer, by Workspace id: they go with the next send and are then cleared.
    var composerChips: [String: [ComposerChip]] = [:]
    /// The nodes selected in the open design canvas, by Workspace id: the composer offers them as a chip.
    var designSelection: [String: ComposerChip] = [:]
    /// Set by the composer just before `send`, which takes it (one-shot): the chips of that message.
    @ObservationIgnored var stagedChips: [ComposerChip] = []
    /// Why a failed pending message failed when the send itself failed ("Couldn't reach the server"); no entry means it was
    /// sent but never came back in the chat. By pending message id.
    var pendingReason: [String: String] = [:]
    /// The pane a pending message goes to (a Session's Lead, a Worker), for Retry. Workspace agent messages have none.
    @ObservationIgnored var pendingTarget: [String: String] = [:]
    /// Failed pending messages already sent again by themselves once (`retryFailedPending`): after that it is up to you.
    @ObservationIgnored var autoRetried: Set<String> = []
    /// Workspaces archived from the sidebar, by `archiveKey` (the root path, which outlives herdr's ids). Kept in
    /// UserDefaults; sending a message to an archived Workspace's agent unarchives it.
    var archivedWorkspaceKeys: Set<String> = []
    /// When you last had each Workspace open (ms, by `archiveKey`). Activity after it is unread.
    var lastViewedAt: [String: Double] = [:]
    /// When you last opened each Workspace (ms, by `archiveKey`): ⌘K lists the most recent first (`PaletteStore.swift`).
    /// Unlike `lastViewedAt` it is only ever a visit, never seeded from activity.
    var workspaceVisitedAt: [String: Double] = [:]
    /// When you last unarchived a Workspace (ms, by `archiveKey`). It is not auto-archived again until it has new activity.
    var keptAt: [String: Double] = [:]
    /// Now in ms; tests set it to pin the 3-day rule.
    @ObservationIgnored var clock: () -> Double = { Date().timeIntervalSince1970 * 1000 }
    /// Where the four above are kept: `UserDefaults.standard` in the app; an off-screen render passes a scratch suite so
    /// it never writes the app's preferences (`--render-server-switcher`).
    @ObservationIgnored let prefs: UserDefaults

    init(demo: Bool, connections: ConnectionStore? = nil, prefs: UserDefaults = .standard, serverId: String? = nil) {
        self.demo = demo
        self.prefs = prefs
        drafts = ComposerDrafts(defaults: demo ? nil : prefs)
        if demo { setupGate = .open }
        archivedWorkspaceKeys = Set(prefs.stringArray(forKey: "archivedWorkspaces") ?? [])
        lastViewedAt = (prefs.dictionary(forKey: "workspaceLastViewedAt") as? [String: Double]) ?? [:]
        keptAt = (prefs.dictionary(forKey: "workspaceKeptAt") as? [String: Double]) ?? [:]
        workspaceVisitedAt = (prefs.dictionary(forKey: "workspaceVisitedAt") as? [String: Double]) ?? [:]
        sidebarTab = prefs.string(forKey: Self.sidebarTabKey).flatMap(SidebarTab.init(rawValue:)) ?? .workspaces
        // Demo mode never talks to a server, so it doesn't read the saved connections (or the Keychain).
        let connections = connections ?? (demo ? ConnectionStore(defaults: UserDefaults(suiteName: "dev.shephrd.demo") ?? .standard,
                                                                 vault: MemoryVault()) : ConnectionStore())
        self.connections = connections
        let id = demo ? ServerConnection.localId : (serverId.flatMap { connections.connection($0)?.id } ?? connections.activeId)
        self.serverId = id
        api = demo ? APIClient() : connections.api(for: connections.connection(id) ?? .thisMac)
        trackChips()
        if !demo { api = clientWatchingAuth(api, id: id) }
    }

    // MARK: - Lifecycle

    func start() {
        minuteTimer = Task { [weak self] in
            while !Task.isCancelled {
                try? await Task.sleep(nanoseconds: 60_000_000_000)
                self?.minuteTick &+= 1
                // Hourly: is there an update? (The server fetches main on its own, at most every 30 minutes.)
                if let self, self.minuteTick % 60 == 0 {
                    await self.loadCompat()
                }
            }
        }
        if demo {
            connection = .demo
            DemoData.load(into: self)
            selfCheck = Coverage.check(raw: nil, decoded: state, decodeFailures: [])
            openOnOverviewOnce()
            applyLaunchArgumentsOnce()
            return
        }
        connectServer()
    }

    /// The last window on this server closed (`StoreRegistry`): stop the event stream, the polls and every request in
    /// flight, so a store nobody shows costs nothing. `start()` again reconnects from scratch.
    func stop() {
        minuteTimer?.cancel()
        minuteTimer = nil
        stream?.stop()
        stream = nil
        auditPoll?.cancel()
        auditDebounce?.cancel()
        serverGeneration += 1
        if !demo { api.session.invalidateAndCancel() }
    }

    /// Reads the active server's state and audit and opens its event stream. Events and replies are tagged with the
    /// generation they started in, so nothing from a server that was switched away from lands in the store.
    private func connectServer() {
        let generation = serverGeneration
        Task { await loadState() }
        auditPoll = Task { [weak self] in
            while !Task.isCancelled {
                await self?.loadAudit()
                try? await Task.sleep(nanoseconds: 30_000_000_000)
            }
        }
        let stream = EventStream(api: api)
        self.stream = stream
        stream.start(
            onPayload: { [weak self] data in
                guard let self, self.serverGeneration == generation else { return }
                self.receive(data, coalescing: true)
            },
            onStatus: { [weak self] status in
                guard let self, self.serverGeneration == generation else { return }
                self.streamStatus(status)
            }
        )
    }

    private func streamStatus(_ status: EventStream.Status) {
        switch status {
        case .unauthorized:
            serverUnauthorized(serverId)
        case .connecting:
            if case .offline = connection { return } // keep the banner up while retrying
            connection = .connecting
        case .open:
            connection = .online
            // A server that answers again has restarted (or never left): its notice is over. An update still running
            // shows from `serverUpdate.running`, which `loadCompat` reads below.
            applyLifecycle(nil)
            // First: it decides whether the app shows at all (`SetupStore.swift`).
            Task { await loadSetup() }
            Task {
                await loadCompat()
            }
            Task { await reloadMeetings() }
            // The `ideas` event only fires on a change: read the list on every (re)connect.
            Task { await loadIdeas() }
            // And the idea cards (#90): they come as `attention` events for the "ideas" scope, only on a change.
            Task { await loadIdeaCards() }
            // The Supervisor's Needs-you cards: the `attention` event for `supervisor` only fires on a change.
            Task { await loadSupervisorCards() }
            // The load guard (`LoadStore.swift`): its reading and system cards, and this Mac's thermal state.
            Task { await loadSystemLoad() }
            // `artifact` events sent while the stream was down are gone too: a republished plan would stay at its old version.
            Task { await reloadArtifacts() }
            // `messages` events sent while the stream was down are gone: read the open chats again, and those with a
            // message still waiting for its echo.
            Task { await reloadOpenChats() }
        case .offline(let reason, _):
            connection = .offline(reason: reason)
        }
    }

    /// Screenshot helpers: `--workspace <name>` selects a Workspace, `--tab <n>` opens its n-th project tab, `--voice`
    /// enters voice mode on a live interview, `--palette` opens ⌘K. Applied once, after the first state.
    /// Launch and reconnect land on the Overview page (the sidebar's "Supervisor" entry), unless an idea page is open.
    /// Runs before `applyLaunchArgumentsOnce` and the held `pendingURL`, which navigate away from it on purpose.
    func openOnOverviewOnce() {
        guard !openedOnOverview, state != nil else { return }
        openedOnOverview = true
        guard selectedIdeaId == nil else { return }
        showOverview = true
    }

    private func applyLaunchArgumentsOnce() {
        guard !launchArgsApplied, state != nil else { return }
        launchArgsApplied = true
        let args = ProcessInfo.processInfo.arguments
        if let i = args.firstIndex(of: "--workspace"), i + 1 < args.count,
           let ws = workspaces.first(where: { $0.name == args[i + 1] || $0.id == args[i + 1] || $0.displayName == args[i + 1] }) {
            selectedWorkspaceId = ws.id
        }
        if let i = args.firstIndex(of: "--tab"), i + 1 < args.count, let n = Int(args[i + 1]),
           let ws = selectedWorkspace {
            let projects = self.projects(in: ws)
            if n >= 1 && n <= projects.count { select(tab: .project(projects[n - 1].id)); showOverview = false }
        }
        if args.contains("--voice") {
            let orchId: String? = {
                switch selectedTab {
                case .workspaceAgent: return selectedWorkspace.map { AppStore.agentPane($0.id) }
                case .project(let id): return id
                case .closed, .terminal: return nil
                }
            }()
            if let orchId {
                if let a = alignments.values.first(where: { $0.orchestratorId == orchId && $0.status == .live }) {
                    voice = VoiceSession(orchestratorId: orchId, alignmentId: a.id, topic: a.topic)
                }
            }
        }
        if args.contains("--palette") { showPalette = true }
        if let i = args.firstIndex(of: "--playbook") {
            if i + 1 < args.count, args[i + 1] == "workspace" { playbookOpenScope = .workspace }
            // A sheet presented while the window is still being created stops the window from appearing (or is
            // dropped): wait until the main window is on screen.
            Task { @MainActor [weak self] in
                for _ in 0..<100 where !NSApp.windows.contains(where: { $0.isVisible && $0.frame.width >= 1000 }) {
                    try? await Task.sleep(nanoseconds: 100_000_000)
                }
                try? await Task.sleep(nanoseconds: 500_000_000)
                self?.showPlaybook = true
            }
        }
    }

    // MARK: - Events

    /// Decodes one SSE payload. A failure is logged to stderr with its event type and keyPath, and counted.
    /// `coalescing` (the live stream): `messages` events are held and applied together at most every `messageFlushInterval`,
    /// the last version of each message winning, so an agent streaming a reply costs the main thread a few redraws a second
    /// instead of one per token. Any other event applies the held ones first, so order is kept.
    func receive(_ data: Data, coalescing: Bool = false) {
        let type = DecodeDiagnostics.eventType(data)
        HangWatchdog.note(event: type)
        do {
            let event = try JSONDecoder().decode(ServerEvent.self, from: data)
            recordSkipped(type: type)
            if coalescing, case .messages(let paneIds, let sessionId, let messages) = event {
                holdMessages(paneIds: paneIds, sessionId: sessionId, messages: messages)
                return
            }
            flushHeldMessages()
            switch event {
            case .state:
                lastStateJSON = data
                rawWorkspaceCounts = Coverage.rawCountsByWorkspace(data).map { Dictionary($0.map { ($0.id, $0.counts) }, uniquingKeysWith: { a, _ in a }) }
            case .statePatch:
                for (id, c) in Coverage.rawPatchCounts(data) { rawWorkspaceCounts?[id] = c }
            default:
                break
            }
            apply(event)
        } catch {
            _ = DecodeIssues.drain()
            recordDecodeFailure(error, type: type)
        }
    }

    /// The shortest gap between two applications of held `messages` events (the first after a quiet spell applies at once).
    static let messageFlushInterval: Double = 0.08

    private func holdMessages(paneIds: [String], sessionId: String, messages: [ChatMessage]) {
        // One hold is one session's messages.
        if paneIds.contains(where: { heldMessages[$0].map { $0.sessionId != sessionId } ?? false }) { flushHeldMessages() }
        for pane in paneIds {
            var held = heldMessages[pane] ?? HeldMessages(sessionId: sessionId)
            for m in messages {
                if let i = held.index[m.id] { held.list[i] = m } else { held.index[m.id] = held.list.count; held.list.append(m) }
            }
            heldMessages[pane] = held
        }
        let sinceLast = Date().timeIntervalSince(lastMessageFlush)
        if sinceLast >= Self.messageFlushInterval { flushHeldMessages(); return }
        guard heldFlush == nil else { return }
        heldFlush = Task { @MainActor [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(max(0.005, Self.messageFlushInterval - sinceLast) * 1_000_000_000))
            self?.heldFlush = nil
            self?.flushHeldMessages()
        }
    }

    /// Applies the held `messages` events now (what the stream would have applied one by one).
    func flushHeldMessages() {
        heldFlush?.cancel()
        heldFlush = nil
        guard !heldMessages.isEmpty else { return }
        let held = heldMessages
        heldMessages = [:]
        lastMessageFlush = Date()
        for (pane, h) in held { receiveMessages(h.list, sessionId: h.sessionId, into: pane) }
    }

    /// Elements a lenient decode skipped: logged and counted like failures, though the rest of the payload applied.
    func recordSkipped(type: String) {
        for line in DecodeDiagnostics.drainSkipped(type: type) {
            DecodeDiagnostics.log(line)
            decodeFailures.append(line)
            decodeFailureCount += 1
        }
    }

    func recordDecodeFailure(_ error: Error, type: String) {
        let line = DecodeDiagnostics.describe(error, type: type)
        DecodeDiagnostics.log(line)
        decodeFailures.append(line)
        if decodeFailures.count > 200 { decodeFailures.removeFirst(decodeFailures.count - 200) }
        decodeFailureCount += 1
    }

    func apply(_ event: ServerEvent) {
        switch event {
        case .state(let s):
            setState(s)
        case .statePatch(let patches, let updatedAt):
            // A patch before any whole state has nothing to apply to; the state sent on connect always comes first.
            guard let current = state else { break }
            setState(current.applying(patches, updatedAt: updatedAt))
        case .messages(let paneIds, let sessionId, let messages):
            for pane in paneIds { receiveMessages(messages, sessionId: sessionId, into: pane) }
        case .feed:
            break // The Group chat isn't part of this app yet.
        case .plan(let plan):
            plans[plan.orchestratorId] = plan
        case .meetings(let list):
            meetings = list.sorted { $0.startsAt < $1.startsAt }
        case .alignment(let a):
            alignments[a.id] = a
            if voice?.alignmentId == nil, voice?.orchestratorId == a.orchestratorId { voice?.alignmentId = a.id }
        case .workspaceAgent(let a):
            if workspaceAgents[a.workspaceId] != a { workspaceAgents[a.workspaceId] = a }
            if a.status == .idle || a.status == .waiting { scheduleRequests(workspaceId: a.workspaceId) }
        case .attention(let wsId, let items, let snoozed, let cleared, let recovering):
            setAttention(items, for: wsId)
            if let snoozed { attentionSnoozed[wsId] = snoozed }
            if let cleared { attentionCleared[wsId] = cleared }
            if let recovering { attentionRecovering[wsId] = recovering }
        case .request(let r):
            var list = requests[r.workspaceId] ?? []
            if let i = list.firstIndex(where: { $0.id == r.id }) { list[i] = r } else { list.insert(r, at: 0) }
            requests[r.workspaceId] = list
        case .playbook(let wsId):
            playbookChanged(workspaceId: wsId)
        case .artifact(let a):
            upsertArtifact(a)
        case .standups(let wsId, let list):
            standups[wsId] = list.first
        case .slackSummary(let s):
            slackSummary = s
        case .actionItems(let s):
            actionItems = s
        case .notify(let n):
            MacNotifications.shared.post(n, serverId: serverId)
        case .ideas(let list):
            // The sidebar's Ideas section and the idea page (#80; `IdeasStore.swift`).
            setIdeas(list)
        case .capabilities(let caps):
            // Nothing shows an agent's capabilities yet (Settings → Agent tools and the chat-header chip come later).
            // Now they do (#135): Settings → Agent tools and the chat-header chip (`AgentToolsChip.swift`) read this, and
            // the event replaces that agent's capabilities whole.
            agentCapabilities[caps.paneId] = caps
            composerSkillsReadAt = [:]
        case .load(let l):
            if systemLoad != l { systemLoad = l }
        case .supervisor(let agent, let state):
            // Its chat arrives as ordinary `messages` events for pane `agent:supervisor`.
            applySupervisor(agent: agent, state: state)
        case .prodwatch(let state):
            if prodWatchState != state { prodWatchState = state }
        case .skills(let o):
            skillsOverview = o
            composerSkillsReadAt = [:]
        case .serverLifecycle(let l):
            applyLifecycle(l)
        case .unknown:
            break
        }
    }

    /// A new fleet state, whole or patched. Assigning `state` invalidates every view that reads it, so an unchanged one
    /// (`updatedAt` aside) is dropped here, and the per-Workspace copies are written only when they differ.
    private func setState(_ s: FleetState) {
        if var same = state {
            same.updatedAt = s.updatedAt
            if same == s { return }
        }
        state = s
        seedLastViewed()
        markViewed(selectedWorkspaceId)
        for ws in s.workspaces {
            if let a = ws.workspaceAgent, workspaceAgents[ws.id] != a { workspaceAgents[ws.id] = a }
            if attention[ws.id] == nil && !demo { Task { await loadAttention(workspaceId: ws.id) } }
        }
        // A fresh state carries each Orchestrator's plan; drop overrides it has caught up with.
        for ws in s.workspaces {
            for o in ws.orchestrators {
                if let p = o.plan, let override = plans[o.id], (p.updatedAt ?? 0) >= (override.updatedAt ?? 0) {
                    plans[o.id] = nil
                }
            }
        }
        if selectedWorkspaceId == nil || !s.workspaces.contains(where: { $0.id == selectedWorkspaceId }) {
            selectedWorkspaceId = (s.workspaces.first { !isArchived($0) } ?? s.workspaces.first)?.id
        }
        openOnOverviewOnce()
        restoreWronglyArchivedOnce()
        refreshBlockedPrompts()
        selfCheck = Coverage.check(rawCounts: rawWorkspaceCounts.map { Coverage.total($0.map { (id: $0.key, counts: $0.value) }) },
                                   decoded: s, decodeFailures: decodeFailures)
        scheduleAudit()
        applyLaunchArgumentsOnce()
        if let u = pendingURL { pendingURL = nil; open(u) }
    }

    /// Upserts by message id, so both incremental and whole-transcript `messages` events work.
    /// The thread is reassigned only when a message is new or different: every view showing it redraws on assignment.
    func merge(_ messages: [ChatMessage], into paneId: String) {
        mergeCount += 1
        if !mergeInPlace(messages, into: paneId) {
            let current = transcripts[paneId] ?? []
            var byId = Dictionary(current.map { ($0.id, $0) }, uniquingKeysWith: { _, b in b })
            var changed = false
            for m in messages where byId[m.id] != m {
                byId[m.id] = m
                changed = true
            }
            if changed || transcripts[paneId] == nil { transcripts[paneId] = byId.values.sorted { $0.ts < $1.ts } }
        }
        // Drop optimistic user messages the transcript now shows: each by its own echo (`PendingSend`, as on the iPhone).
        if var p = pending[paneId], !p.isEmpty {
            let sent = p.map { pendingSends[$0.id] ?? PendingSend(text: $0.text, existing: [], id: $0.id, sentAt: $0.ts) }
            let echoed = PendingSend.echoes(of: sent, in: messages)
            // Only when something went: assigning a dictionary property invalidates every chat reading `pending`.
            if !echoed.isEmpty {
                let gone = Set(echoed.values)
                echoes.formUnion(echoed.keys)
                for (echoId, pendingId) in echoed { if let c = pendingChips[pendingId] { sentChips[echoId] = c } }
                p.removeAll { gone.contains($0.id) }
                pending[paneId] = p
                for id in gone {
                    if pendingFailed.contains(id) { pendingFailed.remove(id) }
                    pendingReason[id] = nil
                    pendingTarget[id] = nil
                    autoRetried.remove(id)
                    pendingWire[id] = nil
                    pendingChips[id] = nil
                    pendingSends[id] = nil
                }
            }
        }
    }

    /// The usual cases without rebuilding the thread: a message already there changing in place (a reply streaming in, at
    /// the end) or new ones arriving after the last, in order. False when the thread must be re-sorted (an older timestamp,
    /// a moved message, a duplicate id in the batch), or there is none yet.
    private func mergeInPlace(_ messages: [ChatMessage], into paneId: String) -> Bool {
        guard let list = transcripts[paneId], Set(messages.map(\.id)).count == messages.count else { return false }
        var edits: [(Int, ChatMessage)] = []
        var appends: [ChatMessage] = []
        var lastTs = list.last?.ts ?? -.infinity
        for m in messages {
            if let i = list.lastIndex(where: { $0.id == m.id }) {
                if list[i] == m { continue }
                guard list[i].ts == m.ts else { return false }
                edits.append((i, m))
            } else {
                guard m.ts >= lastTs else { return false }
                appends.append(m)
                lastTs = m.ts
            }
        }
        if edits.isEmpty && appends.isEmpty { return true }
        // One mutation through the dictionary's own storage: one change notice, and no copy of the whole thread.
        transcripts[paneId]!.applyEdits(edits, appending: appends)
        return true
    }

    // MARK: - Derived

    var workspaces: [Workspace] { state?.workspaces ?? [] }
    var selectedWorkspace: Workspace? { workspaces.first { $0.id == selectedWorkspaceId } ?? workspaces.first }
    var selectedTab: TabSelection { selectedWorkspace.flatMap { tabByWorkspace[$0.id] } ?? .workspaceAgent }

    var selectedTabOrchestratorId: String? {
        switch selectedTab {
        case .project(let id): return id
        case .workspaceAgent, .closed, .terminal: return nil
        }
    }

    func workspaceAgent(in ws: Workspace) -> Orchestrator? { Coverage.workspaceAgent(in: ws) }

    func projects(in ws: Workspace) -> [Orchestrator] { Coverage.projects(in: ws) }

    func orchestrator(_ id: String) -> Orchestrator? {
        for ws in workspaces { if let o = ws.orchestrators.first(where: { $0.id == id }) { return o } }
        return nil
    }

    /// The sidebar's Workspaces list: everything not archived, in server order.
    var activeWorkspaces: [Workspace] { workspaces.filter { !isArchived($0) } }
    var archivedWorkspaces: [Workspace] { workspaces.filter { isArchived($0) } }

    /// Archived by hand, or automatically (`isAutoArchived`). A Workspace with an open Needs-you card is never archived,
    /// by hand or not: the card brings it back, and the archive rule applies again once the last card clears. Likewise
    /// a Workspace with queued or running work (`isBusy`) shows as active, without touching `archivedWorkspaceKeys`: the
    /// user's archive intent returns when the work ends.
    func isArchived(_ ws: Workspace) -> Bool {
        !hasOpenCards(ws) && !isBusy(ws) && (isManuallyArchived(ws) || isAutoArchived(ws))
    }

    /// Queued or running work in the Workspace (`WorkspaceArchive.isBusy`): the local-agent queue (`systemLoad.slots`),
    /// Sessions and Projects (cloud boxes too), Workers and the Workspace agent.
    func isBusy(_ ws: Workspace) -> Bool {
        WorkspaceArchive.isBusy(ws, running: runningAgents(in: ws), slotQueue: slotQueue)
    }

    /// An open Needs-you card: a live one or a Project that needs you. A snoozed card counts too (quietly: no badge),
    /// since it is still open and comes back.
    func hasOpenCards(_ ws: Workspace) -> Bool {
        attentionCount(ws.id) > 0 || !snoozedItems(ws.id).isEmpty || ws.orchestrators.contains(where: \.needsYou)
    }

    func isManuallyArchived(_ ws: Workspace) -> Bool { archivedWorkspaceKeys.contains(Self.archiveKey(ws)) }

    /// Auto-archive: not the open Workspace, nothing queued or running, nothing needs you, and no activity for 3 days
    /// (`WorkspaceArchive.idleLimit`). Nothing is stored: a Workspace that gets work or activity is active again.
    func isAutoArchived(_ ws: Workspace) -> Bool {
        let key = Self.archiveKey(ws)
        guard ws.id != selectedWorkspaceId,
              !isBusy(ws),
              !ws.orchestrators.contains(where: \.needsYou),
              attentionCount(ws.id) == 0,
              WorkspaceArchive.isIdleLongEnough(lastActivity: max(ws.lastActivityAt ?? 0, latestActivity(ws)), now: clock()) else { return false }
        // Unarchived by hand: stays out until something new happens there.
        if let kept = keptAt[key], latestActivity(ws) <= kept { return false }
        return true
    }

    /// Newest activity of any agent in the Workspace (ms).
    func latestActivity(_ ws: Workspace) -> Double {
        ws.orchestrators.map { o in max(o.lastActivityAt ?? 0, o.agents.map { $0.lastActivityAt ?? 0 }.max() ?? 0) }.max() ?? 0
    }

    /// Activity since you last had the Workspace open.
    func hasUnread(_ ws: Workspace) -> Bool {
        guard let seen = lastViewedAt[Self.archiveKey(ws)] else { return false }
        return latestActivity(ws) > seen
    }

    private func markViewed(_ workspaceId: String?) {
        guard let id = workspaceId, let ws = workspaces.first(where: { $0.id == id }) else { return }
        let key = Self.archiveKey(ws)
        let now = max(Date().timeIntervalSince1970 * 1000, latestActivity(ws))
        if let seen = lastViewedAt[key], seen >= latestActivity(ws), now - seen < 60_000 { return } // Skip no-op writes.
        lastViewedAt[key] = now
        prefs.set(lastViewedAt, forKey: "workspaceLastViewedAt")
    }

    /// A Workspace seen for the first time counts as read up to its current activity.
    private func seedLastViewed() {
        var changed = false
        for ws in workspaces where lastViewedAt[Self.archiveKey(ws)] == nil {
            lastViewedAt[Self.archiveKey(ws)] = latestActivity(ws)
            changed = true
        }
        if changed { prefs.set(lastViewedAt, forKey: "workspaceLastViewedAt") }
    }

    static func archiveKey(_ ws: Workspace) -> String { ws.root ?? ws.id }

    func workspace(of orchestratorId: String) -> Workspace? {
        workspaces.first { $0.orchestrators.contains { $0.id == orchestratorId } }
    }

    func plan(for o: Orchestrator) -> ProjectPlan? { plans[o.id] ?? o.plan }

    func chatPane(for o: Orchestrator) -> String {
        if let p = chatPaneByOrchestrator[o.id], o.agents.contains(where: { $0.paneId == p }) { return p }
        return o.leadPaneId
    }

    /// Opens the Session's real terminal in place of its chat, watching, and takes control at once.
    func beginTakeover(paneId: String) {
        guard !demo, takeovers[paneId] == nil else { return }
        let session = TakeoverSession(paneId: paneId, transport: APITakeoverTransport(api: api))
        takeovers[paneId] = session
        Task { await session.take() }
    }

    /// Back to the chat: control is given back and the stream closed.
    func endTakeover(paneId: String) {
        takeovers[paneId]?.stop()
        takeovers[paneId] = nil
    }

    /// The selected tab is a Session whose terminal is taken over (`TakeoverStage`): the View menu's Toggle Details applies.
    var isTakenOverTabSelected: Bool {
        guard let ws = selectedWorkspace, case .project(let id) = selectedTab,
              let o = ws.orchestrators.first(where: { $0.id == id }) else { return false }
        return takeovers[chatPane(for: o)] != nil
    }

    /// Lead plus Workers that are working right now.
    func runningAgents(in o: Orchestrator) -> Int {
        (o.status == .working ? 1 : 0) + o.spawned.filter { $0.status == .working }.count
    }

    func runningAgents(in ws: Workspace) -> Int { ws.orchestrators.reduce(0) { $0 + runningAgents(in: $1) } }
    var totalRunning: Int { workspaces.reduce(0) { $0 + runningAgents(in: $1) } }
    var projectsNeedingYou: Int { workspaces.reduce(0) { $0 + projects(in: $1).filter(\.needsYou).count } }

    func messages(for paneId: String) -> [ChatMessage] {
        // Nothing pending (nearly always): hand back the stored thread itself. `+` would copy it, and a copy never
        // compares equal by identity, so every `==` on a long thread (the chat's `Equatable` rows) walked all of it.
        guard let waiting = pending[paneId], !waiting.isEmpty else { return transcripts[paneId] ?? [] }
        return (transcripts[paneId] ?? []) + waiting
    }

    var todayMeetings: [Meeting] {
        let cal = Calendar.current
        return meetings.filter {
            cal.isDateInToday(Date(timeIntervalSince1970: $0.startsAt / 1000)) && $0.status != .cancelled
        }
    }

    func alignment(forMeeting id: String) -> Alignment? {
        let base = id.split(separator: "@").first.map(String.init) ?? id
        return alignments.values
            .filter { $0.meetingId == id || $0.meetingId == base }
            .max { $0.startedAt < $1.startedAt }
    }

    var voiceAlignment: Alignment? { voice?.alignmentId.flatMap { alignments[$0] } }

    // MARK: - Selection

    func select(workspace id: String) {
        selectedWorkspaceId = id
        showOverview = false
        voice = nil
        showSidebarTab(.workspaces)
    }

    // MARK: - Archive

    func archive(_ ws: Workspace) {
        setArchived(ws, true)
        // Move off it, so the selection stays in the visible list.
        if selectedWorkspace?.id == ws.id, let next = activeWorkspaces.first(where: { $0.id != ws.id }) {
            select(workspace: next.id)
        }
    }

    func unarchive(_ ws: Workspace) {
        setArchived(ws, false)
        keptAt[Self.archiveKey(ws)] = clock()
        prefs.set(keptAt, forKey: "workspaceKeptAt")
    }

    /// One-time restore (per Mac, `workspaceArchiveRestoreDone` in `prefs`), on the first state: un-archives every Workspace
    /// in `archivedWorkspaceKeys` that is busy (`isBusy`) or has had activity within `WorkspaceArchive.idleLimit`, since the
    /// old rule archived those too eagerly. Logs each one. Workspaces not in the state yet keep their archive (and the
    /// pass is not marked done until a state with Workspaces arrived). Returns the restored Workspace names.
    @discardableResult
    func restoreWronglyArchivedOnce() -> [String] {
        guard !prefs.bool(forKey: Self.archiveRestoreKey), let s = state, !s.workspaces.isEmpty else { return [] }
        prefs.set(true, forKey: Self.archiveRestoreKey)
        var restored: [String] = []
        for ws in s.workspaces where isManuallyArchived(ws) {
            let busy = isBusy(ws)
            let idle = WorkspaceArchive.isIdleLongEnough(lastActivity: max(ws.lastActivityAt ?? 0, latestActivity(ws)), now: clock())
            guard busy || !idle else { continue }
            unarchive(ws)
            keptAt[Self.archiveKey(ws)] = nil // A restore is not "kept by hand": normal rules apply from here.
            prefs.set(keptAt, forKey: "workspaceKeptAt")
            NSLog("[shephrd] archive restore: %@ (%@)", ws.name, busy ? "queued or running work" : "active within 3 days")
            restored.append(ws.name)
        }
        return restored
    }

    static let archiveRestoreKey = "workspaceArchiveRestoreDone"

    private func setArchived(_ ws: Workspace, _ archived: Bool) {
        let key = Self.archiveKey(ws)
        if archived { archivedWorkspaceKeys.insert(key) } else { archivedWorkspaceKeys.remove(key) }
        prefs.set(Array(archivedWorkspaceKeys).sorted(), forKey: "archivedWorkspaces")
    }

    func select(tab: TabSelection) {
        guard let ws = selectedWorkspace else { return }
        if tabByWorkspace[ws.id] != tab { voice = nil }
        tabByWorkspace[ws.id] = tab
    }

    func jump(to orchestratorId: String) {
        guard let ws = workspace(of: orchestratorId) else { return }
        selectedWorkspaceId = ws.id
        showOverview = false
        voice = nil
        tabByWorkspace[ws.id] = .project(orchestratorId)
        showSidebarTab(.workspaces)
    }

    // MARK: - State and coverage

    /// `GET /state` once at launch, so the UI fills before the first SSE event (and so the self-check sees raw JSON).
    func loadState() async {
        let generation = serverGeneration
        do {
            let data = try await api.raw("GET", "state")
            guard generation == serverGeneration else { return }
            do {
                let s = try JSONDecoder().decode(FleetState.self, from: data)
                recordSkipped(type: "GET /state")
                lastStateJSON = data
                rawWorkspaceCounts = Coverage.rawCountsByWorkspace(data).map { Dictionary($0.map { ($0.id, $0.counts) }, uniquingKeysWith: { a, _ in a }) }
                apply(.state(s))
            } catch {
                recordDecodeFailure(error, type: "GET /state")
            }
        } catch {
            // Offline: the event stream's banner reports it.
        }
    }

    /// Re-reads the audit 2 s after a `state` event (bursts of events trigger one read).
    private func scheduleAudit() {
        guard !demo else { return }
        auditDebounce?.cancel()
        auditDebounce = Task { [weak self] in
            try? await Task.sleep(nanoseconds: 2_000_000_000)
            guard !Task.isCancelled else { return }
            await self?.loadAudit()
        }
    }

    func loadAudit() async {
        guard !demo else { return }
        do {
            let data = try await api.raw("GET", "audit")
            do {
                audit = try JSONDecoder().decode(AuditReport.self, from: data)
                auditProblem = nil
            } catch {
                recordDecodeFailure(error, type: "GET /audit")
                auditProblem = "The audit reply didn't decode"
            }
        } catch APIClient.APIError.http(let status, _) where status == 404 {
            audit = nil
            auditProblem = "The server has no /api/audit yet"
        } catch {
            audit = nil
            auditProblem = error.localizedDescription
        }
    }

    /// Agents herdr has that the app can't show: the server audit's `missing`, plus app-side drops from the self-check.
    var agentsNotShown: Int {
        let serverMissing = audit?.missing.count ?? 0
        guard let c = selfCheck else { return serverMissing }
        return serverMissing + max(0, c.raw.agents - c.shown.agents) + max(0, c.raw.workers - c.shown.workers)
    }

    /// Total herdr agents: the audit's count when known, otherwise what the state carries.
    var agentsTotal: Int {
        if let n = audit?.herdr?.agents { return n }
        guard let c = selfCheck else { return 0 }
        return max(c.raw.agents + c.raw.workers, c.decoded.agents + c.decoded.workers)
    }

    // MARK: - Agents

    func loadContent(paneId: String) async {
        guard !demo else { return }
        if let ws = AppStore.workspaceId(ofAgentPane: paneId) { await loadAgent(workspaceId: ws); return }
        do {
            let (content, page, offline) = try await api.content(paneId: paneId, limit: Self.chatPageSize, before: nil)
            recordSkipped(type: "GET /agents/\(paneId)/content")
            switch content {
            case .transcript(let sessionId, let messages):
                terminals[paneId] = nil
                if offline { offlinePanes.insert(paneId) } else { offlinePanes.remove(paneId) }
                applyNewestPage(messages, sessionId: sessionId, page: page, into: paneId)
            case .offline:
                if terminals[paneId] != nil { terminals[paneId] = nil }
                offlinePanes.insert(paneId)
            case .terminal(let text):
                offlinePanes.remove(paneId)
                // Re-read every few seconds while open: an unchanged screen isn't written (it would redraw the view).
                if terminals[paneId] != text { terminals[paneId] = text }
            }
        } catch {
            report(error)
        }
    }

    /// `GET /stats/transcripts` fallbacks, for the line under a cloud chat that fell back to its screen; nil when unreadable.
    func transcriptFallbacks() async -> TranscriptFallbacks? {
        if demo { return nil }
        return try? await api.transcriptFallbacks()
    }

    func screen(paneId: String) async -> String {
        if demo { return "(demo) no terminal" }
        do { return try await api.screen(paneId: paneId) } catch { return "Couldn't read the screen: \(error.localizedDescription)" }
    }

    /// Sends `text` to `paneId` as a prompt (typed + Enter). Shows it right away as a pending bubble in `showIn`.
    /// A reply (`ReplyDraft.wireText`, or a decision card's `Re:` quick reply) goes with its header (docs/API.md
    /// "Replies"); the bubble shows the quote and your words, which is what the server's echo carries.
    func send(_ text: String, to paneId: String, showIn chatPane: String) {
        let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        let reply = ReplyRef.parse(trimmed)
        let msg = ChatMessage(id: "local-\(UUID().uuidString)", role: .user, text: reply?.text ?? trimmed,
                              ts: Date().timeIntervalSince1970 * 1000, replyTo: reply?.ref)
        // Your messages the chat already has are not its echo, whatever they say ("ok", sent twice).
        pendingSends[msg.id] = PendingSend(text: trimmed, existing: transcripts[chatPane] ?? [], id: msg.id, sentAt: msg.ts)
        pending[chatPane, default: []].append(msg)
        chatSent[chatPane] = msg.id
        // Sending goes to the end: a "Show in chat" still waiting for its message doesn't take you away again.
        if chatFocus[chatPane] != nil { chatFocus[chatPane] = nil }
        pendingWire[msg.id] = trimmed
        let chips = stagedChips
        stagedChips = []
        if !chips.isEmpty { pendingChips[msg.id] = chips }
        if AppStore.workspaceId(ofAgentPane: paneId) == nil { pendingTarget[msg.id] = paneId }
        // Talking to an archived Workspace's agent brings the Workspace back.
        if let ws = workspaces.first(where: { isArchived($0) && AppStore.agentPane($0.id) == paneId }) {
            unarchive(ws)
        }
        // The headless Workspace agent has its own route.
        if let wsId = AppStore.workspaceId(ofAgentPane: paneId) {
            sendToAgent(workspaceId: wsId, text: trimmed, pendingId: msg.id, chips: chips.map(\.chip))
            return
        }
        if demo {
            DemoData.reply(to: trimmed, in: chatPane, store: self)
            return
        }
        Task {
            do { try await api.prompt(paneId: paneId, text: trimmed, clientId: msg.id) } catch {
                // Kept, not dropped: it shows "Not sent" with Retry, and goes again by itself once the server is back.
                failSend(msg.id, error)
            }
        }
    }

    func sendKeys(_ keys: [String], to paneId: String) {
        if demo {
            prompts[paneId] = nil
            toast = "Sent \(keys.joined(separator: " ")) (demo)"
            return
        }
        Task {
            do {
                try await api.keys(paneId: paneId, keys: keys)
                prompts[paneId] = nil
            } catch { report(error) }
        }
    }

    /// Answers a blocked agent's prompt card through `POST /agents/:paneId/prompt/answer` (option index or free text).
    /// Shows a spinner while it runs, then removes the card at once (the agent's status catches up a moment later).
    /// On 409 the screen changed: re-read the prompt so the card shows what is there now.
    func answerPrompt(paneId: String, optionIndex: Int? = nil, text: String? = nil) {
        let expect = prompts[paneId]?.parsed?.question
        if demo {
            prompts[paneId] = nil
            toast = "Answered (demo)"
            return
        }
        answering.insert(paneId)
        Task {
            defer { answering.remove(paneId) }
            do {
                try await api.answerPrompt(paneId: paneId, optionIndex: optionIndex, text: text, expect: expect)
                prompts[paneId] = nil
                answeredAt[paneId] = Date()
            } catch APIClient.APIError.http(let status, _) where status == 409 {
                toast = "The question changed. Here is the new one."
                await loadPrompt(paneId: paneId)
            } catch {
                report(error)
            }
        }
    }

    func focus(paneId: String) {
        if demo { toast = "Open in herdr (demo)"; return }
        Task { do { try await api.focus(paneId: paneId) } catch { report(error) } }
    }

    /// Fetches the parsed prompt of every blocked Lead or Worker pane we don't have yet; drops stale ones.
    func refreshBlockedPrompts() {
        guard !demo else { return }
        var blocked = Set<String>()
        for ws in workspaces {
            for o in ws.orchestrators {
                if o.status == .blocked { blocked.insert(o.leadPaneId) }
                for a in o.agents where a.status == .blocked { blocked.insert(a.paneId) }
                for s in o.spawned where s.status == .blocked { blocked.insert(s.paneId) }
            }
        }
        for pane in prompts.keys where !blocked.contains(pane) { prompts[pane] = nil }
        for pane in answeredAt.keys where !blocked.contains(pane) { answeredAt[pane] = nil }
        for pane in blocked where prompts[pane] == nil && !answering.contains(pane) {
            // Just answered: give herdr a few seconds to report the new status before asking again.
            if let t = answeredAt[pane], Date().timeIntervalSince(t) < 4 { continue }
            Task { await loadPrompt(paneId: pane) }
        }
    }

    /// `GET /agents/:paneId/prompt`, polled while the server is still `parsing` (up to ~20 s).
    func loadPrompt(paneId: String) async {
        prompts[paneId] = .parsing
        for _ in 0..<14 {
            do {
                let p = try await api.panePrompt(paneId: paneId)
                prompts[paneId] = p
                if case .parsing = p {
                    try? await Task.sleep(nanoseconds: 1_500_000_000)
                    continue
                }
                return
            } catch {
                prompts[paneId] = .failed(error: error.localizedDescription)
                return
            }
        }
    }


    /// Starts a Project: a new tab whose agent gets `prompt` as its first Message. `kind` nil → the server's configured
    /// `orchestrator` primary harness (`HarnessSettings`), Claude Code until changed in Settings → General.
    /// `cloud`: an Instabox Session (a box of its own) instead of a local tab.
    func startProject(in ws: Workspace, prompt: String, kind: TabAgentKind? = nil, cloud: Bool = false) {
        if demo { toast = "Starting a new \(cloud ? "Instabox" : kind?.displayName ?? "agent") project tab (demo)"; return }
        Task {
            do { _ = try await api.newProject(workspaceId: ws.id, kind: kind, prompt: prompt, cloud: cloud) } catch { report(error) }
        }
    }

    func loadWorkers(orchestratorId: String) async {
        guard !demo else { return }
        do {
            workers[orchestratorId] = try await api.workers(orchestratorId: orchestratorId)
            recordSkipped(type: "GET /orchestrators/\(orchestratorId)/workers")
        } catch { report(error) }
    }

    // MARK: - Calendar

    func reloadMeetings() async {
        guard !demo else { return }
        let cal = Calendar.current
        let start = cal.startOfDay(for: Date())
        let end = cal.date(byAdding: .day, value: 1, to: start)!
        do {
            meetings = try await api.meetings(from: start, to: end).sorted { $0.startsAt < $1.startsAt }
            // Live alignment meetings: fetch their interviews so the sidebar can show progress.
            for m in meetings where m.kind == .alignment {
                let orchId = m.orchestratorId ?? AppStore.agentPane(m.workspaceId)
                if let list = try? await api.latestAlignments(orchestratorId: orchId) {
                    for a in list { alignments[a.id] = a }
                }
            }
        } catch {
            // Offline is already shown by the banner.
        }
    }

    func book(_ req: NewMeetingRequest) {
        if demo {
            let m = Meeting(id: UUID().uuidString, workspaceId: req.workspaceId, orchestratorId: req.orchestratorId,
                            kind: MeetingKind(rawValue: req.kind) ?? .run, title: req.title, subtitle: "\(req.durationMin) min",
                            startsAt: req.startsAt, durationMin: req.durationMin, prompt: req.prompt, recurrence: req.recurrence,
                            status: .scheduled, chips: [], createdAt: Date().timeIntervalSince1970 * 1000)
            meetings = (meetings + [m]).sorted { $0.startsAt < $1.startsAt }
            return
        }
        Task {
            do {
                let m = try await api.bookMeeting(req)
                if !meetings.contains(where: { $0.id == m.id }) {
                    meetings = (meetings + [m]).sorted { $0.startsAt < $1.startsAt }
                }
            } catch { report(error) }
        }
    }

    /// "Join" on a live alignment meeting: opens its tab and enters voice mode on its interview.
    func join(_ meeting: Meeting) {
        let orchId = meeting.orchestratorId ?? AppStore.agentPane(meeting.workspaceId)
        if meeting.orchestratorId == nil { openWorkspaceAgent(meeting.workspaceId) } else { jump(to: orchId) }
        if let a = alignment(forMeeting: meeting.id), a.status == .live || a.status == .paused {
            voice = VoiceSession(orchestratorId: orchId, alignmentId: a.id, topic: a.topic)
            return
        }
        voice = VoiceSession(orchestratorId: orchId, alignmentId: nil, topic: meeting.title)
        if demo { return }
        Task {
            do {
                if let a = try await api.startMeeting(id: meeting.id) {
                    alignments[a.id] = a
                    voice?.alignmentId = a.id
                }
            } catch { report(error); voice = nil }
        }
    }

    // MARK: - Voice

    /// The composer's mic: asks the agent to interview you on `topic`.
    func startVoice(orchestratorId: String, topic: String) {
        if let a = alignments.values.first(where: { $0.orchestratorId == orchestratorId && $0.status == .live }) {
            voice = VoiceSession(orchestratorId: orchestratorId, alignmentId: a.id, topic: a.topic)
            return
        }
        voice = VoiceSession(orchestratorId: orchestratorId, alignmentId: nil, topic: topic)
        if demo { DemoData.startAlignment(orchestratorId: orchestratorId, topic: topic, store: self); return }
        Task {
            do {
                let a = try await api.startAlignment(orchestratorId: orchestratorId, topic: topic, meetingId: nil)
                alignments[a.id] = a
                voice?.alignmentId = a.id
            } catch { report(error); voice = nil }
        }
    }

    func answer(_ text: String) {
        guard var a = voiceAlignment, let q = a.current else { return }
        // Optimistic: mark it answered so the UI moves on; the server's `alignment` event confirms.
        if let i = a.questions.firstIndex(where: { $0.id == q.id }) {
            a.questions[i].answer = text
            a.questions[i].answeredAt = Date().timeIntervalSince1970 * 1000
            alignments[a.id] = a
        }
        if demo { return }
        Task { do { try await api.answer(alignmentId: a.id, questionId: q.id, answer: text) } catch { report(error) } }
    }

    func setPaused(_ paused: Bool) {
        guard var a = voiceAlignment else { return }
        a.status = paused ? .paused : .live
        alignments[a.id] = a
        if demo { return }
        Task { do { try await api.alignment(a.id, action: paused ? "pause" : "resume") } catch { report(error) } }
    }

    func endVoice() {
        guard let a = voiceAlignment else { voice = nil; return }
        var done = a
        done.status = .done
        alignments[a.id] = done
        voice = nil
        if demo { toast = "Saved. \(a.outcome ?? "")"; return }
        Task { do { try await api.alignment(a.id, action: "end") } catch { report(error) } }
    }

    // MARK: - Errors

    func report(_ error: Error) {
        DevTrace.log(.error, "error: \(error.localizedDescription)")
        if case APIClient.APIError.decoding(let line) = error {
            DecodeDiagnostics.log(line)
            decodeFailures.append(line)
            decodeFailureCount += 1
            selfCheck?.decodeFailures = decodeFailures
            selfCheck?.ok = false
        }
        if case .offline = connection { return }
        // A request a server switch cancelled (its session was invalidated) isn't worth a toast.
        if (error as? URLError)?.code == .cancelled { return }
        toast = error.localizedDescription
    }
}

// MARK: - Server connections

extension AppStore {
    /// `api` with its 401 hook pointed at `id`'s connection.
    fileprivate func clientWatchingAuth(_ client: APIClient, id: String) -> APIClient {
        var client = client
        client.onUnauthorized = { [weak self] in
            Task { @MainActor in self?.serverUnauthorized(id) }
        }
        return client
    }

    /// A remote server refused the token: mark the connection "needs re-pairing", stop the stream, and say so once.
    func serverUnauthorized(_ id: String) {
        guard id == serverId, connections.connection(id)?.isRemote == true else { return }
        let already = connections.connection(id)?.needsRepair == true
        connections.setNeedsRepair(id)
        stream?.stop()
        stream = nil
        auditPoll?.cancel()
        connection = .offline(reason: "\(server.name) refused this Mac's token (revoked, or unused for 90 days). Pair it again.")
        if !already { toast = "\(server.name) needs pairing again" }
    }

    /// Makes `id` the active server: stops the old stream and in-flight requests, clears every piece of server state
    /// and selection (so nothing from the previous server shows), and connects to the new one. Choosing the server that
    /// is already active and online does nothing unless `force` (a re-pairing, whose new token must be picked up).
    func switchServer(to id: String, force: Bool = false) {
        guard !demo, let target = connections.connection(id) else { return }
        guard force || id != serverId || connection != .online else { return }
        stream?.stop()
        stream = nil
        auditPoll?.cancel()
        auditDebounce?.cancel()
        serverGeneration += 1
        // In-flight requests to the old server fail as cancelled (and are dropped) instead of landing here later.
        api.session.invalidateAndCancel()
        serverId = id
        connections.activate(id)
        resetServerState()
        api = clientWatchingAuth(connections.api(for: target), id: id)
        connectServer()
    }

    /// Redeems a `shephrd://pair` link (from outside, or pasted in the switcher), keeps the connection, and switches to it.
    /// Returns the error to show, nil on success.
    @discardableResult
    func pair(_ link: ServerPairLink) async -> String? {
        if demo { return "Pairing isn't available in demo mode" }
        do {
            let (c, token) = try await ServerPairing.redeem(link)
            guard connections.add(c, token: token) else { return "Couldn't save the token in the Keychain" }
            // In the app the registry reconnects that server's store with the new token and moves the windows on this
            // server that asked (the key one) onto it; alone, this store moves itself.
            if let registry {
                registry.paired(c.id, from: self)
            } else {
                switchServer(to: c.id, force: true)
                toast = "Connected to \(c.name)"
            }
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    /// Forgets a paired server; when it was active, the fallback (This Mac, or the next paired server) becomes active.
    func removeServer(_ id: String) {
        if let registry { registry.removeServer(id); return }
        let wasActive = id == serverId
        connections.remove(id)
        if wasActive { switchServer(to: connections.fallbackId) }
    }

    /// "Revoke and forget…": the server revokes this Mac's token, then it is forgotten here. When the server can't be
    /// asked (`.failed`) nothing is forgotten: the caller offers `removeServer` as "Forget anyway".
    @discardableResult
    func revokeAndForgetServer(_ id: String, session: URLSession? = nil) async -> RevokeOutcome {
        let outcome = await connections.revoke(id, session: session)
        if outcome.tokenIsDead { removeServer(id) }
        return outcome
    }

    /// Everything that came from a server, back to how a fresh launch starts. UI preferences kept in UserDefaults
    /// (archived Workspaces, last-viewed times, the editor) stay.
    private func resetServerState() {
        state = nil
        connection = .connecting
        setup = nil
        setupGate = .checking
        serverUpdate = nil
        serverUpdating = false
        serverUpdateProblem = nil
        applyLifecycle(nil)
        serverApi = nil
        missingRoutes = []
        mismatchDismissed = false
        transcripts = [:]
        transcriptPages = [:]
        transcriptSessions = [:]
        loadingOlder = []
        olderFailed = []
        newSession = [:]
        terminals = [:]
        offlinePanes = []
        plans = [:]
        meetings = []
        alignments = [:]
        prompts = [:]
        answering = []
        answeredAt = [:]
        workers = [:]
        prStatus = [:]
        prStatusAt = [:]
        artifacts = [:]
        viewingArtifact = nil
        viewingPR = nil
        viewingCanvas = nil
        canvases = [:]
        prDrafts = [:]
        openingArtifact = nil
        artifactsLoadedAt = [:]
        workspacePrs = [:]
        workspaceRepoPrs = [:]
        workspaceRepoPrsRetries = [:]
        workspacePrsLoadedAt = [:]
        lastStateJSON = nil
        rawWorkspaceCounts = nil
        decodeFailures = []
        decodeFailureCount = 0
        selfCheck = nil
        audit = nil
        auditProblem = nil
        showCoverage = false
        workspaceAgents = [:]
        attention = [:]
        attentionSnoozed = [:]
        attentionCleared = [:]
        attentionRecovering = [:]
        attentionCurrent = [:]
        dismissedAttention = []
        optimisticHidden = [:]
        requests = [:]
        replyDrafts = [:]
        answeredPrompts = []
        answeringPrompts = []
        savingSecrets = []
        needsYouFocus = nil
        chatFocus = [:]
        chatSent = [:]
        echoes = []
        answeringApproval = []
        composerPrefill = [:]
        tabClose = nil
        standups = [:]
        loadingStandups = false
        loadingStandupFor = []
        standupFor = nil
        slackSummary = nil
        loadingSlackSummary = false
        actionItems = nil
        loadingActionItems = false
        wisprReaderTask?.cancel()
        wisprReaderTask = nil
        showOverview = false
        openedOnOverview = false
        ideas = []
        selectedIdeaId = nil
        selectedWorkspaceId = nil
        tabByWorkspace = [:]
        resetTerminals()
        voice = nil
        chatPaneByOrchestrator = [:]
        showPalette = false
        showBooking = false
        showPlaybook = false
        showShortcuts = false
        playbooks = [:]
        subagentsFor = nil
        subagentSelection = nil
        pendingURL = nil
        mediaViewer = nil
        logoImages = [:]
        logoLoads = []
        mergeProgress = [:]
        mergeFailures = [:]
        prStatusAskedAt = [:]
        pending = [:]
        pendingSends = [:]
        chipEpoch &+= 1
    }
}

// MARK: - Workspace agent playbook

extension AppStore {
    /// The `playbooks` key for a Workspace (nil → "", the global playbook alone).
    static func playbookKey(_ workspaceId: String?) -> String { workspaceId ?? "" }

    func playbook(for workspaceId: String?) -> PlaybookView? { playbooks[Self.playbookKey(workspaceId)] }

    /// `GET /playbook` for the sheet. Returns the error to show, nil when it loaded.
    @discardableResult
    func loadPlaybook(workspaceId: String?) async -> String? {
        if demo {
            if let d = demoPlaybook { playbooks[Self.playbookKey(workspaceId)] = d.view(workspaceId) }
            return nil
        }
        do {
            let view = try await api.playbook(workspaceId: workspaceId)
            playbooks[Self.playbookKey(workspaceId)] = view
            recordSkipped(type: "GET /playbook")
            return nil
        } catch {
            return Self.serverMessage(error)
        }
    }

    /// `PUT /playbook` as the user. Returns the error to show (the server's own message), nil on success.
    func editPlaybook(_ edit: PlaybookEdit, viewing workspaceId: String?) async -> String? {
        if demo {
            guard var d = demoPlaybook else { return "No demo playbook" }
            d.edit(edit)
            demoPlaybook = d
            refreshDemoPlaybooks()
            return nil
        }
        do {
            let result = try await api.editPlaybook(edit)
            // The reply's view is for the edited scope; the sheet shows `workspaceId`'s, so re-read when they differ.
            if result.view.workspaceId == workspaceId {
                playbooks[Self.playbookKey(workspaceId)] = result.view
            } else {
                await loadPlaybook(workspaceId: workspaceId)
            }
            return nil
        } catch {
            return Self.serverMessage(error)
        }
    }

    /// `POST /playbook/undo`. A stale undo (409) returns the server's explanation.
    func undoPlaybook(_ change: PlaybookChange, viewing workspaceId: String?) async -> String? {
        if demo {
            guard var d = demoPlaybook else { return "No demo playbook" }
            if let problem = d.undo(change.id) { return problem }
            demoPlaybook = d
            refreshDemoPlaybooks()
            return nil
        }
        do {
            let result = try await api.undoPlaybook(changeId: change.id, workspaceId: workspaceId)
            playbooks[Self.playbookKey(workspaceId)] = result.view
            return nil
        } catch {
            return Self.serverMessage(error)
        }
    }

    /// SSE `playbook`: a global change touches every cached view, an override only its Workspace's. Re-read them
    /// while the sheet is open; otherwise drop them so the next open reads fresh.
    func playbookChanged(workspaceId: String?) {
        let stale = playbooks.keys.filter { workspaceId == nil || $0 == workspaceId }
        for key in stale {
            if showPlaybook {
                Task { await loadPlaybook(workspaceId: key.isEmpty ? nil : key) }
            } else {
                playbooks[key] = nil
            }
        }
    }

    private func refreshDemoPlaybooks() {
        guard let d = demoPlaybook else { return }
        for key in playbooks.keys { playbooks[key] = d.view(key.isEmpty ? nil : key) }
    }

    /// The server's `{error}` text from a failed playbook call, else the error's own description.
    static func serverMessage(_ error: Error) -> String {
        if case APIClient.APIError.http(_, let body) = error,
           let data = body.data(using: .utf8),
           let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
           let message = obj["error"] as? String {
            return message
        }
        return error.localizedDescription
    }
}

private extension Array where Element == ChatMessage {
    mutating func applyEdits(_ edits: [(Int, ChatMessage)], appending: [ChatMessage]) {
        for (i, m) in edits { self[i] = m }
        append(contentsOf: appending)
    }
}
