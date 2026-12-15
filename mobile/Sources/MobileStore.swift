import Foundation
import Observation

/// Everything the phone shows, kept live from the Mac: `GET /api/state` once, then `GET /api/events` (SSE), reconnecting
/// with backoff. The Workspace agent's chat is `GET /workspaces/:id/agent` plus `messages` events for pane `agent:<id>`.
@MainActor @Observable
final class MobileStore {
    /// The app's one store. `ShephrdMobileApp` shows it; Siri and Shortcuts (`CallWorkspaceIntent`, CallIntents.swift)
    /// reach it here, since an intent runs in the app's process with no view to hand it the environment.
    static let shared = MobileStore()

    /// Every paired server and which one is active (Keychain, `ConnectionStore`). Everything below is the active one's.
    private(set) var servers = ConnectionList()
    /// The active server's pairing; nil shows the pair screen.
    var connection: Connection? { servers.active }
    /// The Servers menu's "Pair another server": the pair screen over a paired phone, with a Cancel.
    var addingServer = false
    /// "Re-pair" (the connection error's, or ⋯ → Servers): the pair screen (`addingServer` too) bound to this server's
    /// id; the new pairing replaces that entry in place (`repair`) instead of adding one.
    private(set) var repairingId: String?
    /// A re-pair whose code was for another server (`RepairMatch`): nothing was replaced; the pair screen offers to keep
    /// it as a server of its own (`adoptOtherServer`).
    private(set) var otherServer: Connection?
    /// "Edit address" (the connection error's, or ⋯ → Servers): the sheet for the active server's address.
    var editingAddress = false
    /// Why the active server can't be used, sorted (`ConnectionProblem`): the error banner names it and offers Re-pair
    /// or Edit address. Nil while it answers. `error` still carries the words for the views that show only text.
    private(set) var problem: ConnectionProblem?
    /// Bumped on every connect to a server: the home view is keyed on it, so switching servers rebuilds the whole UI
    /// (selection, navigation stacks, sheets) rather than carrying any of it over.
    private(set) var serverGeneration = 0
    /// Per Workspace: where its loaded chat starts (server pages, newest first).
    var chatPages: [String: TranscriptPage] = [:]
    var loadingOlder: Set<String> = []
    /// The composer's `/` list per Workspace and when each was read (`SlashSuggestions.swift`).
    var composerSkills: [String: ComposerSkills] = [:]
    var composerSkillsReadAt: [String: Date] = [:]
    private(set) var state: FleetState?
    /// The event stream is up.
    private(set) var live = false
    /// What the server last said about itself on the stream (`server-lifecycle`), and since when it is away.
    private(set) var absence = ServerAbsence()
    /// Takes the notice down when the server doesn't come back within `ServerAbsence.grace`.
    @ObservationIgnored private var absenceExpiry: Task<Void, Never>?
    var error: String?
    /// Workspace agent chats by Workspace id, oldest first.
    private(set) var chats: [String: [ChatMessage]] = [:]
    private(set) var agents: [String: WorkspaceAgentState] = [:]
    /// The Supervisor's counters and settings (`GET /api/supervisor`, then SSE `supervisor`); its agent status is
    /// `agents[Supervisor.id]` and its chat `chats[Supervisor.id]` (`ChatTarget.supervisor`). Nil until first read.
    private(set) var supervisorState: SupervisorState?
    /// Prod watch's sources, open anomalies and budget (the SSE `prodwatch` event); read-only for now.
    private(set) var prodWatchState: ProdWatchState?
    private(set) var supervisorSettings: SupervisorSettings?
    /// Messages sent from this phone that haven't come back in the transcript yet, by `ChatTarget.key` (PendingSend.swift).
    private(set) var sending: [String: [PendingSend]] = [:]
    /// The chats opened on the phone, by `ChatTarget.key`: read again when the event stream reconnects, since `messages`
    /// sent while it was down never arrive (a message you sent then stayed "sending" forever, below newer replies).
    @ObservationIgnored private var openChats: [String: ChatTarget] = [:]
    /// Chats whose last read failed (the Mac wasn't reachable), by `ChatTarget.key`: a pending message there can't be
    /// confirmed, so `confirm` shows it as not delivered instead of trusting the agent's last known status.
    @ObservationIgnored private var chatReadFailed: Set<String> = []
    /// A Session chat whose agent has no transcript (`ChannelContent.terminal`), by `ChatTarget.key`: its screen text.
    private(set) var terminals: [String: String] = [:]
    /// Which open Session chat (`ChatTarget.key`) a pane's `messages` events go to: its Lead pane, from `SessionChat`.
    @ObservationIgnored private var sessionPanes: [String: String] = [:]
    /// Why a chat's last send failed, by `ChatTarget.key` (the composer shows it with Retry); cleared by the next send.
    private(set) var sendFailures: [String: String] = [:]
    /// Per chat (`ChatTarget.key`; a Workspace agent's is its Workspace id): the message or Needs-you card the composer is replying to (swipe or long-press → Reply).
    var replyDrafts: [String: ReplyDraft] = [:]
    /// HTML artifacts by Workspace id, newest first (`GET /api/artifacts`, then `artifact` events).
    private(set) var artifacts: [String: [Artifact]] = [:]
    /// The PRs each Workspace's Sessions raised, open first (`GET /api/workspaces/:id/pull-requests`); absent until the first read.
    var workspacePrs: [String: [SessionPr]] = [:]
    /// The combined Todo list per Workspace (`GET /workspaces/:id/todos`); a failed read keeps the last one.
    var workspaceTodos: [String: WorkspaceTodos] = [:]

    /// The rest of the repo's PRs (other open, then merged or closed in the last 14 days), read with `workspacePrs` (`WorkspacePrs.repoPrs`).
    var workspaceRepoPrs: [String: [RepoPr]] = [:]
    /// Agent tools (AgentTools.swift): each agent's MCP servers and skills by pane id (a Session's lead pane, or
    /// `workspace-agent:<ws>`), from `GET /api/agents/:paneId/capabilities` and replaced whole by SSE `capabilities`.
    var capabilities: [String: AgentCapabilities] = [:]
    /// The artifact open in the viewer.
    var viewingArtifact: Artifact?
    /// The artifact `openArtifact` is reading the list for; a later open replaces it.
    @ObservationIgnored private var openingArtifact: String?
    /// A pairing link the app was opened with (camera → QR code), waiting for the user to confirm.
    var pendingLink: PairLink?
    /// "Needs you" by Workspace id, as the Mac's card has it (`GET …/attention` once per Workspace, then `attention` events).
    private(set) var attention: [String: [AttentionItem]] = [:]
    /// Snoozed cards by Workspace id (SSE `attention` `snoozed`, `GET …/attention/snoozed`), soonest to wake first.
    private(set) var snoozed: [String: [AttentionItem]] = [:]
    /// Cards the server cleared by itself (merged PRs, ended requests) by Workspace id, newest first (SSE `attention`
    /// `cleared`, `GET …/attention/cleared`): the "Cleared (n)" history (ClearedViews.swift).
    private(set) var cleared: [String: [AttentionCleared]] = [:]
    /// Cards an agent is fixing by Workspace id (SSE `attention` `recovering`, `GET …/attention/recovering`): nothing to do.
    private(set) var recovering: [String: [AttentionItem]] = [:]
    @ObservationIgnored private var loadingAttention = Set<String>()
    /// Where the inbox asked to go: the project page switches to `mode` and the Todo list scrolls to the Session. Cleared
    /// by whichever view acts on it.
    var focus: InboxFocus?
    /// "What needs me" (`OpenNeedsYouIntent`): `ProjectsHome` opens the Needs-you inbox for every project. A fresh value
    /// per request.
    var showNeedsYou: UUID?
    /// A tapped notification's card (`openCard`, Push.swift): `ProjectsHome` opens the Overview with its Needs-you deck
    /// on that card, then clears it.
    var cardFocus: CardFocus?
    /// A call started from anywhere but the Overview's standup card (the project page's phone button, a notification's
    /// "Call about this", Siri, a `shephrd-mobile://call` link): `CallPresenter` shows it full screen. `startCall` sets it.
    var call: CallController?
    /// An idea to open (#96): `shephrd-mobile://idea/<id>`, or the launch argument `--open-idea <id>` (simulator
    /// screenshots). `ProjectsHome` pushes Ideas → that idea on the Overview, then clears it.
    var ideaFocus: IdeaFocus? = IdeaFocus.launchArgument()
    /// Text the inbox's Reply wants in a project's composer ("@Session "), taken (and cleared) by `ChatView`.
    var replySeed: [String: String] = [:]
    /// A choice picked under a chat message, by decision request id, until the server's copy of the message shows it.
    private(set) var decisionPicks: [String: String] = [:]
    /// Hook-held prompts (`PendingPrompt`) being answered, and those answered here, hidden until the state drops them.
    private(set) var answeringPrompts: Set<String> = []
    private(set) var answeredPrompts: Set<String> = []
    /// `request_secret` cards being saved or cancelled (a spinner on the card); never holds a value.
    private(set) var savingSecrets: Set<String> = []
    /// A card's Merge after its confirm tap, by PR URL (a PR can be on more than one card): merging, merged, or the error.
    private(set) var merges: [String: CardMerge] = [:]
    /// A refused or failed merge's plain line and `gh`'s words (Details only), by PR URL.
    private(set) var mergeFailures: [String: CardMergeFailure] = [:]
    /// Cards whose "Fix conflicts" / "Fix checks" is being sent, by card id.
    private(set) var fixing: Set<String> = []
    /// When each card last asked for its PR's live status, by card id (at most every few seconds).
    @ObservationIgnored private var prStatusAskedAt: [String: Date] = [:]
    /// Each project's standup by Workspace id (the Overview page: `GET /api/standups`, then `standups` events).
    private(set) var standups: [String: Standup] = [:]
    /// A `GET /api/standups` is in flight.
    private(set) var loadingStandups = false
    /// Projects whose own `GET /api/standups?workspaceId=` (the Standup sheet's open and Refresh) is in flight.
    private(set) var loadingStandupFor: Set<String> = []
    /// The Overview's Slack card (`GET /api/slack-summary`, then SSE `slack-summary` events).
    private(set) var slackSummary: SlackSummary?
    /// A Slack summary read or Refresh is in flight.
    private(set) var loadingSlackSummary = false
    /// The Mac's load (the load guard, `GET /api/system/load` on every (re)connect, then the SSE `load` event): the
    /// Overview's banner when it is overloaded or every agent is paused. Nil until read, or from an older Mac.
    private(set) var systemLoad: SystemLoad?
    /// Every idea (Ideas.swift: `GET /api/ideas` on every (re)connect, then SSE `ideas` replaces the list); nil until read.
    private(set) var ideas: [Idea]?
    /// Why an idea's planning agent didn't start (`NewIdeaResult.agentError`, or a failed Start), by idea id.
    var ideaAgentErrors: [String: String] = [:]

    private(set) var client: LanClient?
    private var stream: Task<Void, Never>?
    /// This phone's APNs token (Push.swift), once iOS hands it over; sent to the Mac on every (re)connect.
    @ObservationIgnored var deviceToken: String?
    /// This phone's push settings on the Mac (`POST /api/lan/push`): nil until registered. ⋯ → Notifications.
    var push: LanPush?

    init() {
        #if DEBUG
        // `-connectionProblemFixture [expired|revoked|cert|offline|repair]`: a made-up pairing in that state, no Keychain,
        // no server (ServerRepair.swift).
        if let fixture = ConnectionProblemFixture.launchArgument() {
            fixture.seed(self)
            return
        }
        // `-serverNoticeFixture [updating|restarting|overdue]`: the home while its server updates or restarts, no
        // Keychain, no server (ServerNoticeBanner.swift).
        if let fixture = ServerNoticeFixture.launchArgument() {
            fixture.seed(self)
            return
        }
        #endif
        // An install from before several servers has its one pairing moved into the list here (no re-pair).
        servers = ConnectionStore.load()
        connect()
    }

    #if DEBUG
    /// `ConnectionProblemFixture`: the list and the problem as a real failure would leave them, without connecting.
    func seedProblemFixture(_ list: ConnectionList, problem: ConnectionProblem?, repairing: Bool) {
        servers = list
        self.problem = problem
        error = problem.map { "\($0.title(list.active?.displayName ?? "the server")). \($0.detail)" }
        if repairing {
            repairingId = list.active?.id
            addingServer = true
        }
    }

    /// `ServerNoticeFixture`: the server's word and the stream as they would be then, over `seedProblemFixture`.
    func seedNoticeFixture(_ absence: ServerAbsence, live: Bool) {
        self.live = live
        if live {
            problem = nil
            error = nil
        }
        updateAbsence { $0 = absence }
    }
    #endif

    /// Whether `client` is still the active server's: a request that started before a switch lands after it, and its
    /// answer belongs to the old server, so it is dropped rather than shown.
    func isCurrent(_ client: LanClient) -> Bool { client === self.client }

    var workspaces: [Workspace] { state?.workspaces ?? [] }

    #if DEBUG
    /// `-prodWatchFixture` (ProdWatchSection.swift): Prod watch's sources and anomalies without a server.
    func seedProdWatch(_ state: ProdWatchState) { prodWatchState = state }

    /// `-homeFixture` (HomeFixtures.swift): fixed projects and chats, no server, for recordings of the home pager.
    func seedFixture(_ state: FleetState, chats: [String: [ChatMessage]]) {
        self.state = state
        self.chats = chats
    }

    /// `-supervisorFixture` (SupervisorFixtures.swift): projects, their Needs-you cards and standups, and the Supervisor's
    /// chat, agent, counters and settings, with no server.
    func seedSupervisorFixture(_ fixture: SupervisorFixtures.Seed) {
        state = fixture.state
        attention = fixture.attention
        standups = fixture.standups
        chats[Supervisor.id] = fixture.chat
        chatPages[Supervisor.id] = TranscriptPage(cursor: nil, hasMore: false)
        agents[Supervisor.id] = fixture.agent
        supervisorState = fixture.supervisorState
        supervisorSettings = fixture.settings
    }
    /// `-agentActivityFixture` (AgentActivity.swift): a Workspace agent's state, as from the event stream.
    func fixtureAgent(_ agent: WorkspaceAgentState) { agents[agent.workspaceId] = agent }

    /// `-chatStreamFixture` (ChatStreamFixture.swift): `messages` arriving for a chat, as from the event stream.
    func fixtureReceive(_ key: String, _ messages: [ChatMessage]) { upsert(key, messages) }

    /// `-chatStreamFixture`: the chat read again after a reconnect and replaced whole (`loadChat`'s gap path).
    func fixtureReload(_ key: String) { chats[key] = (chats[key] ?? []).map { $0 }.sorted { $0.ts < $1.ts } }
    #endif

    func workspace(_ id: String) -> Workspace? { workspaces.first { $0.id == id } }

    // MARK: Keyboard

    /// The composers with text in them (chat key → its page's Workspace id): there the plain ⌘-arrows stay the text
    /// field's and only ⌥⌘ navigates (`ProjectsHome.homeKeys`). Written only when a composer turns empty or not.
    private(set) var composersWithText: [String: String] = [:]

    func setComposer(_ key: String, workspaceId: String, hasText: Bool) {
        if hasText, composersWithText[key] == nil { composersWithText[key] = workspaceId }
        if !hasText, composersWithText[key] != nil { composersWithText[key] = nil }
    }

    func composerHasText(in workspaceId: String) -> Bool { composersWithText.values.contains(workspaceId) }

    // MARK: Pairing

    func open(_ url: URL) {
        if let link = CallLink(url) {
            startCall(workspaceId: link.workspaceId, topic: link.topic)
        } else if let id = IdeaFocus.ideaId(url) {
            ideaFocus = IdeaFocus(ideaId: id)
        } else if let link = PairLink(url) {
            pendingLink = link
        } else if let refusal = PairLink.refusal(url) {
            error = refusal
        }
    }

    /// Redeems a pairing link and makes that server the active one (adding it, or replacing its earlier pairing).
    func pair(_ link: PairLink, deviceName: String) async throws {
        let unpaired = LanClient(base: link.url, fingerprint: link.fingerprint, token: nil)
        defer { unpaired.invalidate() }
        let reply = try await unpaired.pair(code: link.code, deviceName: deviceName)
        // A full-scope token drives the whole server; the phone only ever holds a phone-scope one.
        if reply.scope == LanScope.full { throw PairRefused(errorDescription: PairLink.fullScopeRefusal) }
        let c = Connection(url: link.url, fingerprint: link.fingerprint, token: reply.token, deviceId: reply.deviceId,
                           expiresAt: reply.expiresAt, server: reply.server, name: link.name)
        pendingLink = nil
        addingServer = false
        repairingId = nil
        otherServer = nil
        disconnect()
        servers.add(c)
        let saved = ConnectionStore.save(servers)

        connect()
        // After `connect()`, which clears the last server's error.
        if !saved { error = "Couldn't save the pairing in the Keychain; you'll need to pair again after quitting." }
    }

    // MARK: Re-pair and Edit address

    /// Opens the pair screen to re-pair the active server (`repair`).
    func startRepair() {
        guard let id = connection?.id else { return }
        repairingId = id
        otherServer = nil
        addingServer = true
    }

#if DEBUG
    /// `MachinesFixtureScreen`: a pairing list with `activeId` active, no Keychain, no connect.
    func seedMachinesFixture(activeId: String) {
        let info = ServerInfo(id: activeId, name: "studio", hostname: "studio", os: "darwin", version: "0.1.0", herdrVersion: "0.9.5")
        let c = Connection(url: URL(string: "https://100.64.0.8:4849")!, fingerprint: String(repeating: "ab", count: 32), token: "fixture",
                           deviceId: "fixture", expiresAt: (Date().timeIntervalSince1970 + 21 * 86_400) * 1000, server: info, name: "studio")
        servers = ConnectionList(connections: [c], activeId: c.id)
    }
#endif

    /// Opens the pair screen to re-pair the server `id` (the Machines page's row), active or not.
    func startRepair(_ id: String) {
        guard servers.connections.contains(where: { $0.id == id }) else { return }
        repairingId = id
        otherServer = nil
        addingServer = true
    }

    /// "Edit address" on the Machines page's row: the sheet edits the active server, so make `id` the active one first.
    func startEditAddress(_ id: String) {
        switchServer(to: id)
        guard connection?.id == id else { return }
        editingAddress = true
    }

    /// Leaves the pair screen without re-pairing.
    func cancelRepair() {
        repairingId = nil
        otherServer = nil
        addingServer = false
    }

    /// Redeems `link` and swaps it into the server `repairingId` names: same entry, new address, certificate, token and
    /// expiry (`ConnectionList.replace`). When both sides know their server id and they differ, nothing is replaced: the
    /// pairing waits in `otherServer` and this throws the warning (`RepairMatch`).
    func repair(_ link: PairLink, deviceName: String) async throws {
        guard let id = repairingId, let target = servers.connections.first(where: { $0.id == id }) else {
            return try await pair(link, deviceName: deviceName)
        }
        let unpaired = LanClient(base: link.url, fingerprint: link.fingerprint, token: nil)
        defer { unpaired.invalidate() }
        let reply = try await unpaired.pair(code: link.code, deviceName: deviceName)
        if reply.scope == LanScope.full { throw PairRefused(errorDescription: PairLink.fullScopeRefusal) }
        let fresh = Connection(url: link.url, fingerprint: link.fingerprint, token: reply.token, deviceId: reply.deviceId,
                               expiresAt: reply.expiresAt, server: reply.server, name: link.name)
        // An older server (or pairing) without an id can't be told apart: the person chose to re-pair this one.
        if let expected = target.server?.id, let paired = reply.server?.id,
           let warning = RepairMatch.check(expectedId: expected, pairedId: paired, pairedName: fresh.displayName)
               .warning(replacing: target.displayName) {
            otherServer = fresh
            throw PairRefused(errorDescription: warning)
        }
        let wasActive = id == connection?.id
        if wasActive { disconnect() }
        servers.replace(id, with: fresh)
        let saved = ConnectionStore.save(servers)
        pendingLink = nil
        cancelRepair()
        if wasActive { connect() }
        if !saved { error = "Couldn't save the pairing in the Keychain; you'll need to pair again after quitting." }
    }

    /// Keeps the pairing a re-pair turned out to be for another server, as a server of its own (made active).
    func adoptOtherServer() {
        guard let c = otherServer else { return }
        disconnect()
        servers.add(c)
        let saved = ConnectionStore.save(servers)
        pendingLink = nil
        cancelRepair()
        connect()
        if !saved { error = "Couldn't save the pairing in the Keychain; you'll need to pair again after quitting." }
    }

    /// "Edit address": the active server's pairing at `url` (the box moved). Reconnects at once.
    func setAddress(_ url: URL) {
        guard let id = connection?.id else { return }
        disconnect()
        servers.setAddress(url, for: id)
        ConnectionStore.save(servers)
        editingAddress = false
        connect()
    }

    /// The server "Unpair" is asking about (`UnpairDialogs`): the confirmation shows while it is set.
    var unpairRequest: Connection?
    /// A server the revoke couldn't reach: "Forget anyway" is offered, with why and when its token runs out.
    var unpairProblem: UnpairProblem?
    /// A revoke is on the wire (the dialogs wait for it).
    private(set) var unpairing = false

    /// Asks to unpair the active server: shows the confirmation.
    func unpair() {
        unpairRequest = connection
    }

    /// Asks to unpair one server: shows the confirmation.
    func requestUnpair(_ id: String) {
        unpairRequest = servers.connections.first { $0.id == id }
    }

    /// Confirmed: the server revokes this phone's own token (`DELETE /api/lan/me`), then the pairing is forgotten. When the
    /// server can't be asked nothing is forgotten: `unpairProblem` offers "Forget anyway" (`forgetAnyway`).
    func revokeAndUnpair(_ c: Connection) async {
        unpairRequest = nil
        unpairing = true
        defer { unpairing = false }
        // Its own client: the active one may be mid-reconnect, and this one must not be cancelled by a switch.
        let client = LanClient(c)
        let outcome = await client.revokeSelf()
        client.invalidate()
        if outcome.tokenIsDead {
            unpair(c.id)
        } else if case .failed(let reason) = outcome {
            unpairProblem = UnpairProblem(id: c.id, name: c.displayName, expiresAt: c.expiresAt, reason: reason)
        }
    }

    /// "Forget anyway": forgets the pairing on this phone only; its token stays valid on the server until it expires.
    func forgetAnyway(_ problem: UnpairProblem) {
        unpairProblem = nil
        unpair(problem.id)
    }

    func dismissUnpairProblem() { unpairProblem = nil }

    /// Forgets one server's pairing locally, with no revoke (callers ask the server first: `revokeAndUnpair`; the server's copy of
    /// the token stays valid until it expires). The active one: moves to another paired server if there is one, else the
    /// pair screen. Another: only the list changes.
    func unpair(_ id: String) {
        let wasActive = id == connection?.id
        if wasActive { disconnect() }
        servers.remove(id)
        ConnectionStore.save(servers)
        if wasActive { connect() }
    }

    /// Makes another paired server the active one: the whole UI follows it, with nothing kept from the last one.
    func switchServer(to id: String) {
        guard id != connection?.id, servers.connections.contains(where: { $0.id == id }) else { return }
        disconnect()
        servers.activate(id)
        ConnectionStore.save(servers)
        connect()
    }

    /// Stops the active server's stream and every request in flight, and clears everything read from it.
    private func disconnect() {
        stream?.cancel()
        stream = nil
        client?.invalidate()
        client = nil
        state = nil
        chats = [:]
        chatPages = [:]
        loadingOlder = []
        agents = [:]
        capabilities = [:]
        sending = [:]
        openChats = [:]
        chatReadFailed = []
        answeringPrompts = []
        answeredPrompts = []
        savingSecrets = []
        merges = [:]
        terminals = [:]
        sessionPanes = [:]
        decisionPicks = [:]
        attention = [:]
        snoozed = [:]
        cleared = [:]
        recovering = [:]
        loadingAttention = []
        standups = [:]
        loadingStandups = false
        loadingStandupFor = []
        slackSummary = nil
        loadingSlackSummary = false
        ideas = nil
        ideaAgentErrors = [:]
        focus = nil
        cardFocus = nil
        call = nil
        replySeed = [:]
        replyDrafts = [:]
        artifacts = [:]
        workspacePrs = [:]
        workspaceTodos = [:]

        workspaceRepoPrs = [:]
        viewingArtifact = nil
        openingArtifact = nil
        push = nil
        live = false
        error = nil
        problem = nil
        updateAbsence { $0 = ServerAbsence() }
    }

    // MARK: Server updating or restarting

    /// The banner while the server updates or restarts, nil otherwise (`ServerAbsence.notice`). `ConnectionErrorView`
    /// shows it in place of the unreachable error.
    var serverNotice: ServerNotice? { absence.notice(live: live, problem: problem) }

    /// Changes `absence` and sets its expiry; an unchanged one is not written, so nothing redraws.
    private func updateAbsence(_ change: (inout ServerAbsence) -> Void) {
        var next = absence
        change(&next)
        guard next != absence else { return }
        absence = next
        absenceExpiry?.cancel()
        absenceExpiry = nil
        guard let expiresAt = next.expiresAt else { return }
        absenceExpiry = Task { [weak self] in
            try? await Task.sleep(for: .seconds(max(0, expiresAt.timeIntervalSinceNow)))
            guard !Task.isCancelled, let self, self.absence == next else { return }
            // Never came back: unreachable, with its repair actions.
            self.absence = ServerAbsence()
        }
    }

    // MARK: Live state

    private func connect() {
        guard let connection else { return }
        let client = LanClient(connection)
        self.client = client
        serverGeneration += 1
        stream?.cancel()
        if connection.server == nil { identify(connection.id, client) }
        stream = Task { [weak self] in
            var delay: UInt64 = 1
            while !Task.isCancelled {
                do {
                    let s = try await client.state()
                    guard self?.isCurrent(client) == true else { return }
                    self?.state = s
                    self?.error = nil
                    self?.problem = nil
                    // Every (re)connect re-reads "Needs you": `attention` events only say what changed while the stream was up.
                    self?.loadAttention(s.workspaces.map(\.id))
                    // And the idea cards (#90): they arrive as `attention` events for the "ideas" scope.
                    Task { await self?.loadIdeaCards() }
                    // And the Supervisor's cards: the `attention` event for `supervisor` only fires on a change.
                    Task { await self?.loadSupervisorCards() }
                    // And the Mac's load: `load` events only come when it changes.
                    Task { await self?.loadSystemLoad() }
                    // And the ideas: `ideas` events only come when one changes.
                    Task { await self?.loadIdeas() }
                    // The Mac may have forgotten the token (a new pairing, a dead token): tell it again.
                    Task { await self?.registerPush() }
                    // And the open chats: `messages` sent while the stream was down are gone (your own message's echo too).
                    Task { await self?.reloadOpenChats() }
                    // And the artifact lists: a plan republished while the stream was down would stay at its old version.
                    Task { await self?.reloadArtifacts() }
                    for try await ev in client.events() {
                        guard self?.isCurrent(client) == true else { return }
                        // The first event of a new stream: the server is back from whatever it announced.
                        if self?.live == false { self?.updateAbsence { $0.streamOpened() } }
                        self?.live = true
                        delay = 1
                        self?.apply(ev)
                    }
                } catch LanClient.Failure.unauthorized {
                    guard self?.isCurrent(client) == true else { return }
                    self?.live = false
                    // Expired (past `expiresAt`) or revoked: both need a new code, and nothing retries meanwhile.
                    self?.report(.classify(LanClient.Failure.unauthorized, unauthorized: true, expiresAt: connection.expiresAt), on: connection)
                    return
                } catch is CancellationError {
                    return
                } catch {
                    guard self?.isCurrent(client) == true else { return }
                    // Still the current client, so a cancelled request here is the certificate pin, not a switch.
                    self?.report(.classify(error, unauthorized: false, expiresAt: connection.expiresAt), on: connection)
                }
                self?.live = false
                // Announced (`server-lifecycle`), it is restarting for now; silent, it is unreachable.
                self?.updateAbsence { $0.streamDropped() }
                try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
                delay = min(delay * 2, 15)
            }
        }
    }

    /// Shows why `c` can't be used: the sorted problem, and its words in `error` for the views that only show text.
    private func report(_ p: ConnectionProblem, on c: Connection) {
        problem = p
        error = "\(p.title(c.displayName)). \(p.detail)"
    }

    /// A pairing from before servers had an id (an older install's, or an older server's): ask the server which it is,
    /// to name it and to merge it with another pairing of the same server. Best effort; asked again on the next connect.
    private func identify(_ id: String, _ client: LanClient) {
        Task { [weak self] in
            guard let info = try? await client.server(), let self else { return }
            self.servers.setServer(info, for: id)
            ConnectionStore.save(self.servers)
        }
    }

    /// Shows a request's failure, except a cancellation. A `.task(id:)` is cancelled whenever its view goes away (a page
    /// swiped off the lazy pager, a tab switched), and that is not a problem with the Mac: stored as `error`, it showed
    /// "cancelled" under every project's Chat / Todo / Artifacts switch until the stream next reconnected.
    func fail(_ error: Error) {
        if Self.isCancellation(error) { return }
        self.error = error.localizedDescription
    }

    /// A failed send's line under the composer: the server's reason, or a plain one for a cancelled request.
    static func sendFailure(_ error: Error) -> String {
        isCancellation(error) ? "The request was cancelled." : error.localizedDescription
    }

    static func isCancellation(_ error: Error) -> Bool {
        error is CancellationError || (error as? URLError)?.code == .cancelled
    }

    func refresh() async {
        guard let client else { return }
        do {
            let s = try await client.state()
            guard isCurrent(client) else { return }
            state = s
            error = nil
        } catch {
            if isCurrent(client) { fail(error) }
        }
    }

    private func apply(_ ev: ServerEvent) {
        switch ev {
        case .state(let s):
            setState(s)
            // A Workspace that appeared since the last read has no feed yet.
            loadAttention(s.workspaces.map(\.id).filter { attention[$0] == nil })
        case .statePatch(let patches, let updatedAt):
            // Only the changed fields of the Workspaces that changed (the Mac's `state-patch`); a whole state comes first.
            if let current = state { setState(current.applying(patches, updatedAt: updatedAt)) }
        case .attention(let workspaceId, let items, let snoozedItems, let clearedItems, let recoveringItems):
            attention[workspaceId] = items
            if let snoozedItems { snoozed[workspaceId] = snoozedItems }
            if let clearedItems { cleared[workspaceId] = clearedItems }
            if let recoveringItems { recovering[workspaceId] = recoveringItems }
        case .standups(let workspaceId, let list):
            standups[workspaceId] = list.first
        case .slackSummary(let summary):
            slackSummary = summary
        case .workspaceAgent(let a):
            agents[a.workspaceId] = a
        case .supervisor(let agent, let state):
            agents[Supervisor.id] = agent
            if supervisorState != state { supervisorState = state }
        case .messages(let paneIds, _, let messages):
            for pane in paneIds {
                if pane.hasPrefix("agent:") {
                    upsert(String(pane.dropFirst("agent:".count)), messages)
                } else if let key = sessionPanes[pane] {
                    upsert(key, messages)
                }
            }
        case .artifact(let a):
            var list = artifacts[a.workspaceId] ?? []
            list.removeAll { $0.id == a.id }
            list.insert(a, at: 0)
            artifacts[a.workspaceId] = list.sorted { $0.updatedAt > $1.updatedAt }
        case .ideas(let list):
            if list != ideas { ideas = list }
        case .load(let l):
            if l != systemLoad { systemLoad = l }
        case .serverLifecycle(let l):
            updateAbsence { $0.heard(l) }
        case .prodwatch(let state):
            if prodWatchState != state { prodWatchState = state }
        case .capabilities(let agent):
            // Only agents a chat has opened: the rest are read when their chip appears.
            if capabilities[agent.paneId] != nil, capabilities[agent.paneId] != agent { capabilities[agent.paneId] = agent }
            composerSkillsReadAt = [:]
        case .skills:
            composerSkillsReadAt = [:]
        default:
            break
        }
    }

    /// Assigning `state` redraws every view that reads it, so an unchanged one (`updatedAt` aside) is dropped.
    private func setState(_ s: FleetState) {
        if var same = state {
            same.updatedAt = s.updatedAt
            if same == s { return }
        }
        state = s
    }

    private func upsert(_ workspaceId: String, _ incoming: [ChatMessage]) {
        guard chats[workspaceId] != nil else { return } // not opened on the phone yet: it's read in full when opened
        var list = chats[workspaceId] ?? []
        for m in incoming {
            if let i = list.firstIndex(where: { $0.id == m.id }) { list[i] = m } else { list.append(m) }
        }
        list.sort { $0.ts < $1.ts }
        if list != chats[workspaceId] { chats[workspaceId] = list }
        resolveEchoes(workspaceId, incoming)
    }

    /// Your pending messages that `messages` (from the stream or a page read) show back: they leave the pending list.
    private func resolveEchoes(_ key: String, _ messages: [ChatMessage]) {
        guard let pending = sending[key], !pending.isEmpty else { return }
        let left = PendingSend.unechoed(pending, by: messages)
        if left != pending { sending[key] = left }
    }

    /// Every open chat read again (a stream reconnect): what was missed comes in, and your echoes with it.
    private func reloadOpenChats() async {
        for target in openChats.values { await loadChat(target) }
    }

    // MARK: Needs you

    /// "Needs you" for open Workspaces only (a closed one's last feed is ignored), newest first.
    func needsYou(_ workspaceId: String) -> [AttentionItem] {
        guard workspace(workspaceId) != nil else { return [] }
        return (attention[workspaceId] ?? []).sorted { $0.at > $1.at }
    }

    /// Everything waiting on the user, across every open Workspace, the idea cards and the Supervisor's.
    var needsYouCount: Int { workspaces.reduce(0) { $0 + needsYou($1.id).count } + ideaCards.count + supervisorCards.count }

    /// The Supervisor's own open cards (`ask_decision`): `Supervisor.id` in `attention`, from `GET /api/workspaces/supervisor/attention`
    /// (the allowlisted `:id` route) and the `attention` event, newest first. A pick goes to its chat (`send`).
    var supervisorCards: [AttentionItem] { (attention[Supervisor.id] ?? []).sorted { $0.at > $1.at } }

    func loadSupervisorCards() async {
        guard let client else { return }
        // An older server has no Supervisor feed (404): leave it empty.
        guard let items = try? await client.attention(Supervisor.id), isCurrent(client) else { return }
        attention[Supervisor.id] = items
    }

    // MARK: Idea cards (#90)

    /// The idea checklist's open cards (`IdeaCards.scope` in `attention`, from `GET /api/attention/ideas` and the
    /// `attention` event), newest first.
    var ideaCards: [AttentionItem] { (attention[IdeaCards.scope] ?? []).sorted { $0.at > $1.at } }

    /// One idea's open cards (the top of its `IdeaPage`).
    func ideaCards(for ideaId: String) -> [AttentionItem] { ideaCards.filter { $0.cardIdeaId == ideaId } }

    func loadSystemLoad() async {
        guard let client else { return }
        // An older Mac has no load guard (404): no banner.
        guard let l = try? await client.systemLoad(), isCurrent(client) else { return }
        systemLoad = l
    }

    /// Cancel a queued local launch, or move it to the cloud (`action`: `cancel` / `move-to-cloud`).
    func slotQueueAction(_ action: String, _ item: SlotQueueItem) async {
        guard let client else { return }
        if let r = try? await client.slotAction(action, id: item.id), isCurrent(client) { systemLoad?.slots = r.slots }
    }

    func loadIdeaCards() async {
        guard let client else { return }
        // An older server has no idea cards (404): leave the scope empty.
        guard let items = try? await client.ideaAttention(), isCurrent(client) else { return }
        attention[IdeaCards.scope] = items
    }

    /// A choice on an idea card (`POST /api/ideas/:id/answer`, on the LAN allowlist): the card leaves at once and comes
    /// back with the error to show when it fails. Returns nil on success.
    func answerIdea(_ card: AttentionItem, choice: String, note: String? = nil) async -> String? {
        guard let client else { return "Not connected to your Mac." }
        guard let ideaId = card.cardIdeaId, let body = IdeaCards.answer(card, choice: choice, note: note) else {
            return IdeaCards.needsNote(choice) ? "Say what to change." : "Not an idea card."
        }
        do {
            try await client.answerIdea(ideaId, body)
            guard isCurrent(client) else { return nil }
            attention[IdeaCards.scope]?.removeAll { $0.id == card.id }
            await loadIdeaCards()
            return nil
        } catch {
            if case LanClient.Failure.http(409, _) = error { await loadIdeaCards() }
            return error.localizedDescription
        }
    }

    private func loadAttention(_ ids: [String]) {
        guard let client else { return }
        for id in ids where !loadingAttention.contains(id) {
            loadingAttention.insert(id)
            Task { [weak self] in
                // A failed read leaves the feed unknown (nil), not empty, so the next `state` event tries again.
                let items = try? await client.attention(id)
                guard self?.isCurrent(client) == true else { return }
                self?.loadingAttention.remove(id)
                if let items { self?.attention[id] = items }
                if let s = try? await client.snoozedAttention(id), self?.isCurrent(client) == true { self?.snoozed[id] = s }
                if let c = try? await client.clearedAttention(id), self?.isCurrent(client) == true { self?.cleared[id] = c }
                if let r = try? await client.recoveringAttention(id), self?.isCurrent(client) == true { self?.recovering[id] = r }
            }
        }
    }

    /// Cleared cards of open Workspaces, newest first (`workspaceId` narrows it to one).
    func clearedItems(_ workspaceId: String? = nil) -> [AttentionCleared] {
        workspaces.filter { workspaceId == nil || $0.id == workspaceId }
            .flatMap { cleared[$0.id] ?? [] }
            .sorted { $0.at > $1.at }
    }

    /// Cards an agent is fixing in open Workspaces (`workspaceId` narrows it to one).
    func recoveringItems(_ workspaceId: String? = nil) -> [AttentionItem] {
        workspaces.filter { workspaceId == nil || $0.id == workspaceId }.flatMap { recovering[$0.id] ?? [] }
    }

    /// Snoozed cards of open Workspaces, soonest to wake first (`workspaceId` narrows it to one).
    func snoozedItems(_ workspaceId: String? = nil) -> [AttentionItem] {
        workspaces.filter { workspaceId == nil || $0.id == workspaceId }
            .flatMap { snoozed[$0.id] ?? [] }
            .sorted { ($0.snooze?.until ?? 0) < ($1.snooze?.until ?? 0) }
    }

    /// Snooze a card (`POST /api/attention/snooze`): gone from the deck at once, listed under "Snoozed (n)".
    func snooze(_ item: AttentionItem, until: Date) async {
        guard let client else { return }
        let ms = until.timeIntervalSince1970 * 1000
        let (beforeItems, beforeSnoozed) = (attention[item.workspaceId], snoozed[item.workspaceId])
        var s = item
        s.snooze = AttentionSnooze(until: ms, at: Date().timeIntervalSince1970 * 1000)
        attention[item.workspaceId]?.removeAll { $0.id == item.id }
        snoozed[item.workspaceId] = ((snoozed[item.workspaceId] ?? []).filter { $0.id != item.id } + [s]).sorted { ($0.snooze?.until ?? 0) < ($1.snooze?.until ?? 0) }
        do { _ = try await client.snoozeAttention(id: item.id, until: ms) } catch {
            if isCurrent(client) { attention[item.workspaceId] = beforeItems; snoozed[item.workspaceId] = beforeSnoozed }
            self.error = error.localizedDescription
        }
    }

    /// Bring a snoozed card back now (`POST /api/attention/unsnooze`); the server pushes the list with it.
    func unsnooze(_ item: AttentionItem) async {
        guard let client else { return }
        let before = snoozed[item.workspaceId]
        snoozed[item.workspaceId]?.removeAll { $0.id == item.id }
        do { try await client.unsnoozeAttention(id: item.id) } catch {
            if isCurrent(client) { snoozed[item.workspaceId] = before }
            self.error = error.localizedDescription
        }
    }

    /// Reads one Workspace's feed now and waits for it (a tapped notification's card).
    func loadAttentionNow(_ id: String) async {
        guard let client, let items = try? await client.attention(id), isCurrent(client) else { return }
        attention[id] = items
    }

    /// A delivered plan/ops/answer card's decision (`POST /api/attention/outcome`, on the LAN allowlist): Approve /
    /// Request changes, Done / Retry, Got it. Returns nil on success (the card goes away) or the error to show.
    func decide(_ item: AttentionItem, _ decision: OutcomeDecisionKind, note: String? = nil) async -> String? {
        guard let client else { return "Not connected to your Mac." }
        do {
            try await client.decideOutcome(id: item.id, decision: decision, note: note)
            guard isCurrent(client) else { return nil }
            attention[item.workspaceId]?.removeAll { $0.id == item.id }
            if let items = try? await client.attention(item.workspaceId), isCurrent(client) { attention[item.workspaceId] = items }
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    /// Answers a Session's hook-held AskUserQuestion or permission prompt (`POST /api/prompts/:id/answer`, the one
    /// prompt route on the LAN: by id, only while it waits, no keys). Its card leaves the inbox at once. Returns the error
    /// to show, or nil; a 409 (answered in the terminal, timed out) also hides it.
    func answerPrompt(_ prompt: PendingPrompt, _ answer: PendingPromptAnswer) async -> String? {
        guard let client else { return "Not connected to your Mac." }
        answeringPrompts.insert(prompt.id)
        defer { answeringPrompts.remove(prompt.id) }
        do {
            try await client.answerPrompt(id: prompt.id, answer: answer)
        } catch LanClient.Failure.http(409, _) {
            hidePrompt(prompt)
            return "It's no longer waiting: it was answered in the terminal or timed out."
        } catch {
            return error.localizedDescription
        }
        hidePrompt(prompt)
        return nil
    }

    /// Answers a card's terminal prompt (`POST /api/screen-prompts/:id/answer`). Nil when the agent moved on (the card
    /// leaves at once); otherwise what to show on the card: still on its screen, changed (the feed reloads), or the error.
    func answerScreenPrompt(_ card: AttentionItem, _ answer: ScreenPromptAnswer) async -> String? {
        guard let client else { return "Not connected to your Mac." }
        guard let sp = card.screenPrompt else { return "This card has no prompt to answer." }
        do {
            let out = try await client.answerScreenPrompt(id: sp.id, answer: answer)
            guard isCurrent(client) else { return nil }
            if out.movedOn { attention[card.workspaceId]?.removeAll { $0.id == card.id } }
            await reloadFeed(of: card)
            return out.movedOn ? nil : "Sent, but the prompt is still on its screen. Look at it on your Mac."
        } catch LanClient.Failure.http(let status, let body) {
            if status == 409 { await reloadFeed(of: card) }
            return Self.serverError(body) ?? "Couldn't answer it."
        } catch {
            return error.localizedDescription
        }
    }

    /// The feed a card is on, read again: the idea cards, or its Workspace's.
    private func reloadFeed(of card: AttentionItem) async {
        if card.isIdeaCard {
            await loadIdeaCards()
        } else if let client, let items = try? await client.attention(card.workspaceId), isCurrent(client) {
            attention[card.workspaceId] = items
        }
    }

    /// Saves a pasted secret (or cancels the request: `value` nil) with `POST /api/secrets/:id/answer`. The card leaves
    /// the inbox at once. Returns the error to show, or nil; a 409 (the agent stopped waiting) hides it too.
    func answerSecret(_ request: SecretRequest, value: String?) async -> String? {
        guard let client else { return "Not connected to your Mac." }
        savingSecrets.insert(request.id)
        defer { savingSecrets.remove(request.id) }
        do {
            try await client.answerSecret(id: request.id, answer: value.map { SecretAnswer(value: $0) } ?? SecretAnswer(cancel: true))
        } catch LanClient.Failure.http(409, _) {
            hideSecret(request)
            return nil
        } catch LanClient.Failure.http(_, let body) {
            return Self.serverError(body) ?? "Couldn't save it."
        } catch {
            return error.localizedDescription
        }
        hideSecret(request)
        return nil
    }

    /// Uploads the file for a `file` card (`POST /api/secrets/:id/file`). Returns the error to show, or nil; a 409 hides it too.
    func answerSecretFile(_ request: SecretRequest, filename: String, data: Data) async -> String? {
        guard let client else { return "Not connected to your Mac." }
        savingSecrets.insert(request.id)
        defer { savingSecrets.remove(request.id) }
        do {
            try await client.answerSecretFile(id: request.id, filename: filename, data: data)
        } catch LanClient.Failure.http(409, _) {
            hideSecret(request)
            return nil
        } catch LanClient.Failure.http(_, let body) {
            return Self.serverError(body) ?? "Couldn't upload it."
        } catch {
            return error.localizedDescription
        }
        hideSecret(request)
        return nil
    }

    private func hideSecret(_ request: SecretRequest) {
        for ws in attention.keys { attention[ws]?.removeAll { $0.secret?.id == request.id } }
    }

    /// The server's `{error}` text from an error body.
    static func serverError(_ body: String) -> String? {
        guard let data = body.data(using: .utf8), let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
        return obj["error"] as? String
    }

    private func hidePrompt(_ prompt: PendingPrompt) {
        answeredPrompts.insert(prompt.id)
        for ws in attention.keys { attention[ws]?.removeAll { $0.prompt?.id == prompt.id } }
    }

    /// The prompt a Session is waiting on, unless it was just answered here.
    func pendingPrompt(of o: Orchestrator) -> PendingPrompt? {
        guard let p = o.pendingPrompt, !answeredPrompts.contains(p.id) else { return nil }
        return p
    }

    /// A card's Merge, after the explicit confirm tap (`POST /api/attention/merge`, on the LAN allowlist; the Mac checks
    /// the PR again and refuses one it can't merge). On success the card shows ✓ briefly, then the feed is re-read: the
    /// server has resolved it (and the Session closes itself as any merged one does). On failure the error stays on the card.
    func merge(_ item: AttentionItem) async {
        guard let url = item.pr?.url, merges[url] != .merging else { return }
        guard let client else { merges[url] = .failed("Not connected to your Mac."); return }
        merges[url] = .merging
        mergeFailures[url] = nil
        do {
            try await client.mergeAttention(id: item.id, url: url)
            merges[url] = .merged
            try? await Task.sleep(for: .seconds(1.5))
            if let items = try? await client.attention(item.workspaceId) { attention[item.workspaceId] = items }
        } catch let refused as LanClient.MergeRefused {
            // One plain line on the card, `gh`'s words under Details, and the card as GitHub sees it now: a conflicting
            // PR shows Fix conflicts, a merged one ✓ Merged, instead of Retry merge.
            let e = refused.error
            if let fresh = e.item { replaceAttentionItem(fresh) }
            // An agent has it, or the card itself now says what to do: no error line, no Retry.
            if e.item?.prSettled == true || e.recoveryId != nil {
                merges[url] = nil
                return
            }
            mergeFailures[url] = CardMergeFailure(message: e.error, detail: e.detail)
            merges[url] = (e.item.map(\.canMerge) ?? true) ? .failed(e.error) : nil
        } catch LanClient.Failure.http(_, let message) {
            mergeFailures[url] = CardMergeFailure(message: "Couldn't merge. Try again.", detail: message.isEmpty ? nil : message)
            merges[url] = .failed("Couldn't merge. Try again.")
        } catch {
            mergeFailures[url] = CardMergeFailure(message: "Couldn't reach your Mac. Try again.", detail: error.localizedDescription)
            merges[url] = .failed("Couldn't reach your Mac. Try again.")
        }
    }

    /// Clears a failed merge so the card offers Merge again.
    func clearMerge(_ item: AttentionItem) {
        if let url = item.pr?.url, case .failed? = merges[url] { merges[url] = nil }
    }

    #if DEBUG
    /// `-cardFixtures pr-conflicts`: a refused merge on the card, with no server.
    func showMergeFailure(_ f: CardMergeFailure, for url: String) { mergeFailures[url] = f }
    #endif

    /// One card as the Mac sent it again (`pr-status`, a merge refusal), in place.
    func replaceAttentionItem(_ item: AttentionItem) {
        guard var list = attention[item.workspaceId], let i = list.firstIndex(where: { $0.id == item.id }) else { return }
        list[i] = item
        attention[item.workspaceId] = list
    }

    /// A card with a PR came into view, or the app came to the front: the Mac reads the PR again (a read ≤ 15 s old,
    /// pushed to every app) and the card shows it. At most every 5 s per card unless `force`.
    func refreshCardPr(_ item: AttentionItem, force: Bool = false) async {
        guard let client, item.pr != nil else { return }
        let now = Date()
        if !force, let at = prStatusAskedAt[item.id], now.timeIntervalSince(at) < 5 { return }
        prStatusAskedAt[item.id] = now
        guard let fresh = try? await client.attentionPrStatus(id: item.id), isCurrent(client) else { return }
        replaceAttentionItem(fresh)
        if fresh.prSettled, let url = fresh.pr?.url { mergeFailures[url] = nil }
    }

    /// "Fix conflicts" / "Fix checks" (`POST /api/attention/fix`): the card's Session is asked to fix its PR; a closed
    /// one is reopened for it. Returns nil when sent, else the error to show.
    func fix(_ item: AttentionItem) async -> String? {
        guard let problem = item.fixProblem else { return nil }
        guard let client else { return "Not connected to your Mac." }
        fixing.insert(item.id)
        defer { fixing.remove(item.id) }
        do {
            _ = try await client.fixAttention(id: item.id, problem: problem)
            return nil
        } catch LanClient.Failure.http(_, let message) {
            await refreshCardPr(item, force: true)
            return message
        } catch {
            return error.localizedDescription
        }
    }

    /// Dismiss a "✓ Merged" / "Closed" card or an agent's feedback report (`POST /api/attention/pr-dismiss`,
    /// `phoneDismissable`; other cards' Dismiss stays on the Mac).
    func dismissSettled(_ item: AttentionItem) async {
        guard let client, item.phoneDismissable else { return }
        let before = attention[item.workspaceId]
        attention[item.workspaceId]?.removeAll { $0.id == item.id }
        do { try await client.dismissSettledAttention(id: item.id) } catch {
            if isCurrent(client) { attention[item.workspaceId] = before }
            self.error = error.localizedDescription
        }
    }

    /// Opens an artifact by id in the viewer on its current version: the viewer ties a plan's decision to the version it
    /// opened, so the Workspace's list is read first. The cached record is used only when that read fails.
    func openArtifact(_ id: String, workspaceId: String) async {
        let generation = serverGeneration
        openingArtifact = id
        let cached = artifact(id)
        await loadArtifacts(cached?.workspaceId ?? workspaceId, quiet: cached != nil)
        // Another artifact was opened, or the server switched, meanwhile.
        guard openingArtifact == id, generation == serverGeneration else { return }
        openingArtifact = nil
        if let a = artifact(id) { viewingArtifact = a } else { error = "No artifact \(id)" }
    }

    /// The viewer's quick actions for an artifact's current version; empty on any failure (the bar then shows none).
    func artifactActions(_ a: Artifact) async -> [ArtifactAction] {
        guard let client, let r = try? await client.artifactActions(a.id), r.version == a.version else { return [] }
        return r.actions
    }

    /// Runs one of them. Returns who got it ("Speed plan", "Workspace agent"), or throws with the Mac's reason.
    func runArtifactAction(_ a: Artifact, index: Int) async throws -> String {
        guard let client else { throw LanClient.Failure.http(0, "Not connected to your Mac.") }
        return try await client.runArtifactAction(a.id, index: index, version: a.version).name
    }

    /// A decision card's quick reply: sent to the Workspace agent as a chat message tagged with the card, and the card
    /// leaves the list now (the server drops it when the message lands).
    func quickReply(_ item: AttentionItem, optionIndex: Int) async {
        guard let text = item.chatReply(optionIndex: optionIndex) else { return }
        attention[item.workspaceId]?.removeAll { $0.id == item.id }
        await send(item.workspaceId, text: text)
    }

    /// A button under a chat message that asked a decision (`ChatMessage.decision`): the choice goes to the Workspace
    /// agent in the Reply format, which resolves the decision and its card on the server (both leave here at once).
    func pick(_ choice: ChatChoice, in decision: MessageDecision, workspaceId: String) async {
        decisionPicks[decision.requestId] = choice.key
        attention[workspaceId]?.removeAll { $0.id == decision.card }
        await send(workspaceId, text: decision.reply(choice))
    }

    /// Open: go to the item's project, in the view that shows it (Chat for the Workspace agent, Todo for a Session).
    func jump(to item: AttentionItem) {
        // The Supervisor's card has no project to go to: its chat is on the Overview.
        guard item.workspaceId != Supervisor.id else { return }
        focus = InboxFocus(item)
    }

    /// Reply: go to the project's Chat with the Session mentioned in the composer; the Workspace agent passes it on.
    /// The card is quoted above the composer and sent in the `Re:` format (the phone has no Session chat: a Session's
    /// card goes to it through the Workspace agent, which is all the LAN allowlist lets the phone type into).
    func reply(to item: AttentionItem) {
        let name = sessionName(item)
        if let name { replySeed[item.workspaceId] = "@\(name) " }
        replyDrafts[item.workspaceId] = ReplyDraft(item: item, toWorkspaceAgent: true, author: name ?? "Needs you")
        focus = InboxFocus(workspaceId: item.workspaceId, orchestratorId: nil, mode: .chat)
    }

    /// Reply to a message in a chat (`ChatTarget.key`): the quote goes above that chat's composer.
    func startReply(to message: ChatMessage, in key: String, author: String) {
        replyDrafts[key] = ReplyDraft(message: message, author: author)
    }

    func takeReplySeed(_ workspaceId: String) -> String? {
        replySeed.removeValue(forKey: workspaceId)
    }

    /// The Session an item is about, by name; nil for the Workspace agent's own approval.
    func sessionName(_ item: AttentionItem) -> String? {
        guard let id = item.orchestratorId else { return nil }
        return workspace(item.workspaceId)?.orchestrators.first { $0.id == id }?.displayName
    }

    // MARK: Standups (Overview)

    /// Re-reads every project's standup (the Overview page's appear and pull-to-refresh).
    func loadStandups() async {
        guard let client, !loadingStandups else { return }
        loadingStandups = true
        defer { if isCurrent(client) { loadingStandups = false } }
        do {
            let list = try await client.standups()
            guard isCurrent(client) else { return }
            standups = Dictionary(list.map { ($0.workspaceId, $0) }, uniquingKeysWith: { a, _ in a })
        } catch LanClient.Failure.unauthorized {
            if isCurrent(client) { error = LanClient.Failure.unauthorized.errorDescription }
        } catch {
            // Keep the last cards; a failed refresh isn't worth a banner.
        }
    }

    /// Re-reads one project's standup (the Standup sheet: a project page's header button, a long-press on its tile or row).
    func loadStandup(_ workspaceId: String) async {
        guard let client, !loadingStandupFor.contains(workspaceId) else { return }
        loadingStandupFor.insert(workspaceId)
        defer { if isCurrent(client) { loadingStandupFor.remove(workspaceId) } }
        do {
            let list = try await client.standups(workspaceId: workspaceId)
            guard isCurrent(client) else { return }
            standups[workspaceId] = list.first
        } catch LanClient.Failure.unauthorized {
            if isCurrent(client) { error = LanClient.Failure.unauthorized.errorDescription }
        } catch {
            // Keep the last card; the sheet shows when it was written.
        }
    }

    /// The Overview's Slack card: the cached summary, or (`refresh`, the card's button) a fresh read of Slack.
    func loadSlackSummary(refresh: Bool = false) async {
        guard let client, !loadingSlackSummary else { return }
        loadingSlackSummary = true
        defer { if isCurrent(client) { loadingSlackSummary = false } }
        do {
            let s = refresh ? try await client.refreshSlackSummary() : try await client.slackSummary()
            if isCurrent(client) { slackSummary = s }
        } catch {
            // Keep the last summary: the card says when it was read.
        }
    }

    /// "Work on it" from the Slack card's long-press menu: the item goes to `workspaceId`'s agent as a new request and
    /// shows "Sent" at once (the server's answer, then SSE `slack-summary`, bring its live state). False on failure,
    /// with the reason on the error line and the item as it was.
    @discardableResult
    func workOnSlackItem(_ item: SlackTriageItem, workspaceId: String) async -> Bool {
        guard let client else { return false }
        let before = slackSummary
        var sent = item
        sent.work = SlackTriageWork(workspaceId: workspaceId, requestId: "", at: Date().timeIntervalSince1970 * 1000, status: "open",
                                    orchestratorId: nil, paneId: nil, sessionLabel: nil)
        slackSummary = slackSummary?.replacing(item.id, with: sent)
        do {
            let r = try await client.workOnSlackItem(item.id, workspaceId: workspaceId)
            if isCurrent(client) { slackSummary = r.summary }
            return true
        } catch {
            if isCurrent(client) {
                slackSummary = before
                self.error = "Couldn't send it: \(Self.sendFailure(error))"
            }
            return false
        }
    }

    /// Dismiss from the Slack card's long-press menu: gone at once, and for good.
    func dismissSlackItem(_ item: SlackTriageItem) async {
        guard let client else { return }
        let before = slackSummary
        slackSummary = slackSummary?.replacing(item.id, with: nil)
        do {
            let r = try await client.dismissSlackItem(item.id)
            if isCurrent(client) { slackSummary = r.summary }
        } catch {
            if isCurrent(client) {
                slackSummary = before
                self.error = "Couldn't dismiss it: \(Self.sendFailure(error))"
            }
        }
    }

    /// An item being worked on links to its request: that project's page, on its Session when it has one.
    func openSlackWork(_ work: SlackTriageWork) {
        focus = InboxFocus(workspaceId: work.workspaceId, orchestratorId: work.orchestratorId, mode: work.orchestratorId == nil ? .chat : .todo)
    }

    /// "Connect Slack": Composio's sign-in page for Slack (opened in Safari by the caller), or nil when it failed.
    func slackConnectLink() async -> URL? {
        guard let client, let link = try? await client.composioConnect("slack"), let url = URL(string: link.redirectUrl), url.scheme == "https" else { return nil }
        return url
    }

    /// Pull-to-refresh on the Overview page: the standups, the Slack card and every Workspace's "Needs you".
    func refreshOverview() async {
        guard let client else { return }
        async let cards: Void = loadStandups()
        async let slack: Void = loadSlackSummary()
        for ws in workspaces {
            if let items = try? await client.attention(ws.id), isCurrent(client) { attention[ws.id] = items }
        }
        await loadIdeaCards()
        await cards
        await slack
    }

    /// Every open project's card: waiting on you first, then the most recently active.
    var allStandups: [Standup] {
        workspaces.compactMap { standups[$0.id] }
            .sorted { a, b in
                if a.needsYou != b.needsYou { return a.needsYou }
                return a.lastActiveAt > b.lastActiveAt
            }
    }

    /// Everything waiting on the user across every open Workspace, newest first.
    var allNeedsYou: [AttentionItem] {
        (workspaces.flatMap { needsYou($0.id) } + ideaCards).sorted { $0.at > $1.at }
    }

    // MARK: Calls

    /// Starts a call with a Workspace's agent, the same way the Overview's standup card does (a `CallController` on the
    /// active connection; it mints the call on the Mac), shown by `CallPresenter`. `topic` is what the call opens on (a
    /// Needs-you card's title). From Siri or a notification on a cold launch, it waits for the first state (up to 15 s)
    /// so the Workspace's name is known. Not paired: nothing (the pair screen is showing). A Workspace that isn't open:
    /// the error line. A call already up: left alone.
    func startCall(workspaceId: String, topic: String? = nil) {
        guard connection != nil else { return }
        Task {
            for _ in 0..<75 where state == nil { try? await Task.sleep(for: .milliseconds(200)) }
            guard call == nil else { return }
            guard let ws = workspace(workspaceId) else {
                error = state == nil ? "Couldn't reach your Mac to start the call." : "That project isn't open on your Mac any more."
                return
            }
            call = CallController(workspaceId: ws.id, workspaceName: ws.displayName, client: client, topic: topic)
        }
    }

    /// A standup card's tap: its project's page, on the Workspace agent's Chat (as the Mac opens its Workspace agent tab).
    func open(_ s: Standup) {
        focus = InboxFocus(workspaceId: s.workspaceId, orchestratorId: nil, mode: .chat)
    }

    // MARK: Workspace agent chat

    /// Opens a chat at its newest page. A chat already loaded keeps what it has (switching back is instant) and takes
    /// the newest page in, unless that page doesn't meet it (a gap), which replaces it.
    func loadChat(_ workspaceId: String) async {
        guard let client else { return }
        openChats[workspaceId] = .workspaceAgent(workspaceId)
        do {
            let reply = try await client.workspaceAgent(workspaceId, limit: Self.chatPageSize, before: nil)
            guard isCurrent(client) else { return }
            chatReadFailed.remove(workspaceId)
            agents[workspaceId] = reply.agent
            guard case .transcript(_, let messages) = reply.content else {
                chats[workspaceId] = []
                return
            }
            let cached = chats[workspaceId] ?? []
            let meets = reply.page?.cursor.map { c in cached.contains { $0.id == c } } ?? false
            if cached.isEmpty || !meets {
                chats[workspaceId] = messages.sorted { $0.ts < $1.ts }
                chatPages[workspaceId] = reply.page ?? TranscriptPage(cursor: nil, hasMore: false)
                resolveEchoes(workspaceId, messages)
            } else {
                upsert(workspaceId, messages)
            }
        } catch {
            chatReadFailed.insert(workspaceId)
            if isCurrent(client) { fail(error) }
        }
    }

    static let chatPageSize = 60

    /// Whether the server has messages older than the ones loaded.
    func hasOlder(_ workspaceId: String) -> Bool { chatPages[workspaceId]?.hasMore == true }

    /// "Show earlier": the page before the oldest loaded message.
    func loadOlder(_ workspaceId: String) async {
        guard let client, let page = chatPages[workspaceId], page.hasMore, let cursor = page.cursor, !loadingOlder.contains(workspaceId) else { return }
        loadingOlder.insert(workspaceId)
        defer { if isCurrent(client) { loadingOlder.remove(workspaceId) } }
        do {
            let reply = try await client.workspaceAgent(workspaceId, limit: Self.chatPageSize, before: cursor)
            guard isCurrent(client) else { return }
            if case .transcript(_, let messages) = reply.content { upsert(workspaceId, messages) }
            chatPages[workspaceId] = reply.page ?? TranscriptPage(cursor: nil, hasMore: false)
        } catch {
            if isCurrent(client) { fail(error) }
        }
    }

    // MARK: Session chat (a todo's Session page)

    /// Opens a chat at its newest page: the Workspace agent's (`loadChat(_ workspaceId:)`), a live Session's Lead, or a
    /// closed Session's transcript (read-only). A Session chat then stays live through `messages` for its Lead pane.
    func loadChat(_ target: ChatTarget) async {
        if case .workspaceAgent(let ws) = target { return await loadChat(ws) }
        guard let client else { return }
        let key = target.key
        openChats[key] = target
        do {
            guard let (content, page) = try await sessionPage(target, client: client, before: nil), isCurrent(client) else { return }
            chatReadFailed.remove(key)
            guard case .transcript(_, let messages) = content else {
                if case .terminal(let text) = content, terminals[key] != text { terminals[key] = text }
                if chats[key] == nil { chats[key] = [] }
                return
            }
            terminals[key] = nil
            let cached = chats[key] ?? []
            let meets = page?.cursor.map { c in cached.contains { $0.id == c } } ?? false
            if cached.isEmpty || !meets {
                chats[key] = messages.sorted { $0.ts < $1.ts }
                chatPages[key] = page ?? TranscriptPage(cursor: nil, hasMore: false)
                resolveEchoes(key, messages)
            } else {
                upsert(key, messages)
            }
        } catch LanClient.Failure.http(404, _) where target.isClosed || target.isIdea || target.isSupervisor {
            // No transcript was kept for it, the idea has no planning agent running, or this server has no Supervisor yet: the page says so.
            if isCurrent(client) { chats[key] = [] }
        } catch {
            chatReadFailed.insert(key)
            if isCurrent(client) { fail(error) }
        }
    }

    /// "Show earlier" in any chat.
    func loadOlder(_ target: ChatTarget) async {
        if case .workspaceAgent(let ws) = target { return await loadOlder(ws) }
        let key = target.key
        guard let client, let page = chatPages[key], page.hasMore, let cursor = page.cursor, !loadingOlder.contains(key) else { return }
        loadingOlder.insert(key)
        defer { if isCurrent(client) { loadingOlder.remove(key) } }
        do {
            guard let (content, next) = try await sessionPage(target, client: client, before: cursor), isCurrent(client) else { return }
            if case .transcript(_, let messages) = content { upsert(key, messages) }
            chatPages[key] = next ?? TranscriptPage(cursor: nil, hasMore: false)
        } catch {
            if isCurrent(client) { fail(error) }
        }
    }

    private func sessionPage(_ target: ChatTarget, client: LanClient, before: String?) async throws -> (ChannelContent, TranscriptPage?)? {
        switch target {
        case .workspaceAgent:
            return nil
        case .session(let tabId):
            let chat = try await client.sessionChat(tabId, limit: Self.chatPageSize, before: before)
            if isCurrent(client) { sessionPanes[chat.paneId] = target.key }
            return (chat.content, chat.page)
        case .closed(let id):
            let r = try await client.closedContent(id, limit: Self.chatPageSize, before: before)
            return (r.content, r.page)
        case .idea(let id):
            // Its planning agent's pane, kept live through `messages` like a Session's Lead.
            let chat = try await client.ideaChat(id, limit: Self.chatPageSize, before: before)
            if isCurrent(client) { sessionPanes[chat.paneId] = target.key }
            return (chat.content, chat.page)
        case .supervisor:
            // Its chat stays live through `messages` for `agent:supervisor` (the Workspace agent's id scheme, key "supervisor").
            let r = try await client.supervisor(limit: Self.chatPageSize, before: before)
            if isCurrent(client) {
                agents[Supervisor.id] = r.agent
                if supervisorState != r.state { supervisorState = r.state }
                if supervisorSettings != r.settings { supervisorSettings = r.settings }
            }
            return (r.content ?? .transcript(sessionId: "", messages: []), r.page)
        }
    }

    /// Sends from a chat's composer: to the Workspace agent, or straight to a live Session's Lead. A closed one has none.
    /// `attachments` are uploaded images' Mac paths (the Session's Workspace's uploads, for a Session). False when it
    /// failed, so the composer can give the text and images back.
    @discardableResult
    func send(_ target: ChatTarget, text: String, attachments: [String] = []) async -> Bool {
        switch target {
        case .workspaceAgent(let ws):
            return await send(ws, text: text, attachments: attachments)
        case .session, .idea, .supervisor:
            let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let client, !text.isEmpty || !attachments.isEmpty else { return false }
            // What the Lead gets (as the server's `withAttachments` writes it), so the pending bubble shows the images.
            // As for the Workspace agent: a reply's echo is its words plus `replyTo`, so wait for those words.
            return await post(PendingSend(text: text, attachments: attachments, existing: chats[target.key] ?? []), to: target, client: client)
        case .closed:
            return false
        }
    }

    /// Reopening a closed Session isn't a phone route (it starts an agent): the Workspace agent is asked, as you would.
    func askToReopen(_ closed: ClosedSession) async {
        await send(closed.workspaceId, text: "Reopen the closed Session \"\(closed.name)\" (\(closed.id)) so I can keep working in it.")
    }

    // MARK: Pull requests

    /// A failed read keeps the list as it was.
    func loadWorkspacePrs(_ workspaceId: String) async {
        guard let client else { return }
        if let read = try? await client.workspacePrs(workspaceId), isCurrent(client) {
            workspacePrs[workspaceId] = read.prs
            // An older server sends no repo rows: keep what an earlier read had.
            if let repo = read.repoPrs { workspaceRepoPrs[workspaceId] = repo }
        }
    }

    func loadWorkspaceTodos(_ workspaceId: String) async {
        guard let client else { return }
        if let list = try? await client.workspaceTodos(workspaceId), isCurrent(client) { workspaceTodos[workspaceId] = list }
    }

    // MARK: Artifacts

    /// `quiet`: a failure isn't shown (the caller has a record to fall back on, or nobody asked).
    func loadArtifacts(_ workspaceId: String, quiet: Bool = false) async {
        guard let client else { return }
        do {
            let list = try await client.artifacts(workspaceId)
            if isCurrent(client) { artifacts[workspaceId] = list }
        } catch {
            if isCurrent(client), !quiet { fail(error) }
        }
    }

    /// The lists already read, read again (an event stream reconnect).
    private func reloadArtifacts() async {
        for ws in Array(artifacts.keys) { await loadArtifacts(ws, quiet: true) }
    }

    /// An artifact by id from any loaded Workspace (chat chips).
    func artifact(_ id: String) -> Artifact? {
        for list in artifacts.values { if let a = list.first(where: { $0.id == id }) { return a } }
        return nil
    }

    /// The plan page's two calls (`ArtifactBridgeHost`), through the paired connection; nil when not paired.
    func artifactDecisions(_ id: String) -> ArtifactBridgeHost.Backend? {
        guard let client else { return nil }
        return .init(state: { try await client.artifactDecisionState(id) }, decide: { try await client.decideArtifact(id, $0) })
    }

    /// The viewer's fetch, through the paired connection; nil when not paired.
    func artifactFetch() -> ArtifactSchemeHandler.Fetch? { client?.artifactFetch() }

    // MARK: Opening Workspaces

    func knownWorkspaces() async throws -> KnownWorkspaces {
        guard let client else { throw LanClient.Failure.http(0, "Not connected") }
        return try await client.knownWorkspaces()
    }

    /// Opens a Workspace on the Mac and waits for it to be in `state`, so the caller can select it.
    func openWorkspace(root: String) async throws -> String {
        guard let client else { throw LanClient.Failure.http(0, "Not connected") }
        let result = try await client.openWorkspace(root: root)
        let s = try await client.state()
        if isCurrent(client) { state = s }
        return result.workspaceId
    }

    /// Clones a repo URL into `parentDir` on the Mac and opens it, then reloads `state` like `openWorkspace`.
    func cloneWorkspace(repoUrl: String, parentDir: String) async throws -> String {
        guard let client else { throw LanClient.Failure.http(0, "Not connected") }
        let result = try await client.cloneWorkspace(repoUrl: repoUrl, parentDir: parentDir)
        let s = try await client.state()
        if isCurrent(client) { state = s }
        return result.workspaceId
    }

    // MARK: Add from GitHub

    /// The tab's reads and clone, through the paired connection.
    var githubFeed: GitHubFeed {
        GitHubFeed(
            owners: { try await self.pairedClient().githubOwners() },
            repos: { owner, query, page in try await self.pairedClient().githubRepos(owner: owner, query: query, page: page) },
            clone: { name in try await self.pairedClient().githubClone(fullName: name) },
            job: { id in try await self.pairedClient().githubCloneJob(id: id) })
    }

    private func pairedClient() throws -> LanClient {
        guard let client else { throw LanClient.Failure.http(0, "Not connected") }
        return client
    }

    /// A clone finished on the Mac: reload `state` so the new project is there to select.
    func reloadAfterOpen() async {
        guard let client, let s = try? await client.state() else { return }
        if isCurrent(client) { state = s }
    }

    /// Bytes for an image the Mac serves (`ProjectIcon`'s logo seam); nil when unavailable, so the caller keeps its fallback.
    func imageData(_ url: URL) async -> Data? {
        try? await client?.data(url)
    }

    /// Sends a message, with any uploaded images (`attachments`: their Mac paths). The pending bubble holds what the
    /// agent will get, the text then each path on its own line (as the server's `withAttachments` writes it), so it shows
    /// the images and is matched to the sent message when it comes back. False when it failed (the composer keeps them).
    @discardableResult
    func send(_ workspaceId: String, text: String, attachments: [String] = []) async -> Bool {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let client, !text.isEmpty || !attachments.isEmpty else { return false }
        // A reply (or a card's `Re:` quick reply) comes back as its words plus `replyTo`: wait for those words.
        // The Supervisor's chat (a pick on its card comes here too) has its own allowlisted route.
        return await post(PendingSend(text: text, attachments: attachments, existing: chats[workspaceId] ?? []), to: workspaceId == Supervisor.id ? .supervisor : .workspaceAgent(workspaceId), client: client)
    }

    /// Stop on the Workspace agent's activity row: its current turn ends; the `workspace-agent` event takes the row away.
    /// A failure shows like any other failed request, until the next Stop.
    func interruptAgent(_ workspaceId: String) async {
        guard let client else { return }
        if error?.hasPrefix(Self.stopFailed) == true { error = nil }
        do {
            try await client.interruptWorkspaceAgent(workspaceId)
        } catch {
            guard isCurrent(client), !Self.isCancellation(error) else { return }
            self.error = Self.stopFailure(error)
        }
    }

    private static let stopFailed = "Couldn't stop the Workspace agent"

    /// Why a Stop failed. A server from before phones could stop the agent answers 404 ("not available over Wi-Fi"),
    /// which says nothing about what to do; the route's own 404 is a Workspace that is gone.
    static func stopFailure(_ error: Error) -> String {
        if case LanClient.Failure.http(404, let why) = error, why != "Workspace not found" {
            return "\(stopFailed): this server is too old for Stop on the phone. Update Shephrd there, or stop it from the Mac."
        }
        return "\(stopFailed): \(error.localizedDescription)"
    }

    // MARK: Pending messages (PendingSend.swift)

    /// How long a sent message may go without coming back in the chat before it shows as not delivered.
    static let confirmTimeout: TimeInterval = 25

    /// Shows `p` as a pending bubble and sends it. A request that fails takes the bubble away and gives the composer its
    /// words back (false). One that goes through waits for its echo: `confirmTimeout` later it is checked (`confirm`).
    private func post(_ p: PendingSend, to target: ChatTarget, client: LanClient) async -> Bool {
        let key = target.key
        sending[key, default: []].append(p)
        sendFailures[key] = nil
        do {
            try await deliver(p, to: target, client: client)
            return true
        } catch {
            // A failure from the server we just switched away from: its state is gone, nothing to undo.
            guard isCurrent(client) else { return false }
            sending[key]?.removeAll { $0.id == p.id }
            sendFailures[key] = Self.sendFailure(error)
            fail(error)
            return false
        }
    }

    /// The request itself, under the message's `clientId`, then the check for its echo. True when the Mac already had it.
    @discardableResult
    private func deliver(_ p: PendingSend, to target: ChatTarget, client: LanClient) async throws -> Bool {
        let duplicate: Bool
        switch target {
        case .workspaceAgent(let ws): duplicate = try await client.sendToWorkspaceAgent(ws, text: p.text, attachments: p.attachments, clientId: p.id)
        case .idea(let id): duplicate = try await client.sendToIdea(id, text: p.text, attachments: p.attachments, clientId: p.id)
        case .supervisor: duplicate = try await client.sendToSupervisor(text: p.text, attachments: p.attachments, clientId: p.id)
        case .session(let tabId): duplicate = try await client.sendToSession(tabId, text: p.text, attachments: p.attachments, clientId: p.id)
        case .closed: throw LanClient.Failure.http(0, "This Session is closed.")
        }
        scheduleConfirm(p.id, target)
        return duplicate
    }

    private func scheduleConfirm(_ id: String, _ target: ChatTarget) {
        Task { [weak self] in
            try? await Task.sleep(nanoseconds: UInt64(Self.confirmTimeout * 1_000_000_000))
            await self?.confirm(id, target)
        }
    }

    /// A sent message still pending after `confirmTimeout`: read the chat again (its echo may have come while the stream
    /// was down). Still missing, it waits on while its agent is busy (a busy agent takes it between steps), else, or
    /// when the Mac can't be reached to tell, it shows as not delivered, with Retry and Dismiss.
    private func confirm(_ id: String, _ target: ChatTarget) async {
        let key = target.key
        guard sending[key]?.contains(where: { $0.id == id && !$0.failed }) == true else { return }
        await loadChat(target)
        guard let i = sending[key]?.firstIndex(where: { $0.id == id && !$0.failed }) else { return }
        if !chatReadFailed.contains(key) && agentBusy(target) { return scheduleConfirm(id, target) }
        sending[key]?[i].failed = true
    }

    /// Whether the agent a chat talks to is mid-turn: a message sent to it may only show once it takes it.
    private func agentBusy(_ target: ChatTarget) -> Bool {
        switch target {
        case .workspaceAgent(let ws):
            guard let a = agents[ws] else { return false }
            return a.status == .working || a.status == .starting || a.status == .waiting
        case .session(let tabId):
            let o = state?.workspaces.lazy.flatMap(\.orchestrators).first { $0.id == tabId }
            return o?.status == .working || o?.status == .blocked
        case .supervisor:
            guard let a = agents[Supervisor.id] else { return false }
            return a.status == .working || a.status == .starting || a.status == .waiting
        case .idea, .closed:
            return false
        }
    }

    /// Retry on a message not delivered: sent again under the same `clientId`, so the Mac doesn't take it twice if it
    /// did arrive (then the chat is read again for its echo).
    func retry(_ id: String, in target: ChatTarget) async {
        let key = target.key
        guard let client, let i = sending[key]?.firstIndex(where: { $0.id == id }) else { return }
        sending[key]?[i].failed = false
        guard let p = sending[key]?[i] else { return }
        do {
            if try await deliver(p, to: target, client: client) { await loadChat(target) }
        } catch {
            guard isCurrent(client) else { return }
            if let j = sending[key]?.firstIndex(where: { $0.id == id }) { sending[key]?[j].failed = true }
            fail(error)
        }
    }

    /// Dismiss on a message not delivered: it goes away (nothing is sent).
    func dismissPending(_ id: String, in target: ChatTarget) {
        sending[target.key]?.removeAll { $0.id == id }
    }

    /// Uploads one composer image (`POST /api/workspaces/:id/uploads`). An idea's chat or the new idea sheet passes an
    /// `idea:` key (`ChatTarget.ideaUploads`, never a Workspace id) and goes to `POST /api/ideas/uploads` instead.
    func upload(_ workspaceId: String, data: Data, contentType: String, progress: @escaping @Sendable (Double) -> Void) async throws -> UploadedImage {
        guard let client else { throw LanClient.Failure.http(0, "Not connected") }
        if workspaceId == Supervisor.id {
            return try await client.uploadSupervisorImage(data: data, contentType: contentType, progress: progress)
        }
        if ChatTarget.isIdeaKey(workspaceId) {
            return try await client.uploadIdeaImage(data: data, contentType: contentType, progress: progress)
        }
        return try await client.upload(workspaceId, data: data, contentType: contentType, progress: progress)
    }

    // MARK: Ideas (IdeasList.swift, IdeaPage.swift, NewIdeaSheet.swift)

    /// Re-reads every idea (on (re)connect and the list's pull-to-refresh). A failure keeps the last list.
    func loadIdeas() async {
        guard let client else { return }
        do {
            let list = try await client.ideas()
            if isCurrent(client), list != ideas { ideas = list }
        } catch {
            if isCurrent(client), ideas == nil { ideas = [] }
            if isCurrent(client) { fail(error) }
        }
    }

    func idea(_ id: String) -> Idea? { ideas?.first { $0.id == id } }

    /// Makes an idea from a description (`POST /api/ideas`); it is in `ideas` at once (the SSE list follows). When its
    /// planning agent didn't start, `ideaAgentErrors` says why and the idea page offers Start.
    func createIdea(description: String, name: String?, attachments: [String]) async throws -> Idea {
        guard let client else { throw LanClient.Failure.http(0, "Not connected to your Mac.") }
        let name = name?.trimmingCharacters(in: .whitespacesAndNewlines)
        let result = try await client.newIdea(NewIdeaRequest(description: description, name: name?.isEmpty == false ? name : nil,
                                                              attachments: attachments.isEmpty ? nil : attachments))
        guard isCurrent(client) else { return result.idea }
        var list = ideas ?? []
        list.removeAll { $0.id == result.idea.id }
        list.append(result.idea)
        ideas = list.sorted { $0.id < $1.id }
        ideaAgentErrors[result.idea.id] = result.agentError
        return result.idea
    }

    /// Jots a note idea (the Ideas list's quick-add field, #96): first line the title, the rest the note. Returns the
    /// error text, or nil.
    func jotIdea(_ text: String) async -> String? {
        guard let client else { return "Not connected to your Mac." }
        guard let req = IdeaQuickAdd.request(text) else { return "Type the idea first." }
        do {
            let idea = try await client.jotIdea(req)
            if isCurrent(client) { upsertIdea(idea) }
            return nil
        } catch {
            return ideaError(error, "Couldn't save the note.")
        }
    }

    /// Archive / Unarchive (an idea row's long-press, the idea page's ⋯ menu). Returns the error text, or nil.
    @discardableResult
    func setIdeaArchived(_ id: String, _ archived: Bool) async -> String? {
        guard let client else { return "Not connected to your Mac." }
        do {
            let idea = try await client.setIdeaArchived(id, archived: archived)
            if isCurrent(client) { upsertIdea(idea) }
            return nil
        } catch {
            return ideaError(error, archived ? "Couldn't archive it." : "Couldn't unarchive it.")
        }
    }

    /// Rename (a row's long-press, the idea page's ⋯ menu). Success carries the server's note when a herdr tab kept its
    /// old label; the rename stands either way.
    func renameIdea(_ id: String, to name: String) async -> Result<String?, IdeaRequestError> {
        guard let client else { return .failure(IdeaRequestError(message: "Not connected to your Mac.")) }
        do {
            let r = try await client.renameIdea(id, name: IdeaRenameForm.cleaned(name))
            if isCurrent(client) { upsertIdea(r.idea) }
            return .success(r.tabError)
        } catch {
            return .failure(IdeaRequestError(message: ideaError(error, "Couldn't rename it.")))
        }
    }

    /// "Suggest a name": the server's suggestion (never saved), or why the request failed.
    func suggestIdeaName(_ id: String) async -> Result<IdeaNameSuggestion, IdeaRequestError> {
        guard let client else { return .failure(IdeaRequestError(message: "Not connected to your Mac.")) }
        do {
            return .success(try await client.suggestIdeaName(id))
        } catch {
            return .failure(IdeaRequestError(message: ideaError(error, "Couldn't suggest a name.")))
        }
    }

    /// Saves a note idea's title or note. Returns the error text, or nil.
    func updateIdeaNote(_ id: String, title: String?, note: String?) async -> String? {
        guard let client else { return "Not connected to your Mac." }
        do {
            let idea = try await client.updateIdeaNote(id, IdeaNoteRequest(title: title, note: note))
            if isCurrent(client) { upsertIdea(idea) }
            return nil
        } catch {
            return ideaError(error, "Couldn't save the note.")
        }
    }

    /// Deletes a note idea (the server refuses a folder idea). Returns the error text, or nil.
    func deleteIdeaNote(_ id: String) async -> String? {
        guard let client else { return "Not connected to your Mac." }
        do {
            try await client.deleteIdeaNote(id)
            if isCurrent(client) { ideas?.removeAll { $0.id == id } }
            return nil
        } catch {
            return ideaError(error, "Couldn't delete the note.")
        }
    }

    /// "Start checklist" on a note: it becomes a real idea under a new id (its folder name), returned with the error to
    /// show (or the server's note when its planning agent didn't start).
    func startIdeaNote(_ id: String) async -> (idea: Idea?, error: String?) {
        guard let client else { return (nil, "Not connected to your Mac.") }
        do {
            let r = try await client.startIdeaNote(id)
            guard isCurrent(client) else { return (r.idea, nil) }
            ideas?.removeAll { $0.id == id }
            upsertIdea(r.idea)
            ideaAgentErrors[r.idea.id] = r.agentError
            return (r.idea, r.agentError)
        } catch {
            return (nil, ideaError(error, "Couldn't start the checklist."))
        }
    }

    #if DEBUG
    /// Fixture screens (`-ideaRenameFixture`): the ideas list without a Mac.
    func setFixtureIdeas(_ list: [Idea]) { ideas = list }
    #endif

    private func upsertIdea(_ idea: Idea) {
        var list = ideas ?? []
        list.removeAll { $0.id == idea.id }
        list.append(idea)
        ideas = list
    }

    private func ideaError(_ error: Error, _ fallback: String) -> String {
        if case LanClient.Failure.http(_, let body) = error { return Self.serverError(body) ?? (body.isEmpty ? fallback : body) }
        return error.localizedDescription
    }

    /// Starts (or with `restart`, restarts) an idea's planning agent, then re-reads the ideas so its pane shows. Returns
    /// the error to show, or nil.
    func startIdeaAgent(_ id: String, restart: Bool = false) async -> String? {
        guard let client else { return "Not connected to your Mac." }
        do {
            _ = try await client.startIdeaAgent(id, restart: restart)
            guard isCurrent(client) else { return nil }
            ideaAgentErrors[id] = nil
            await loadIdeas()
            return nil
        } catch LanClient.Failure.http(_, let body) {
            let message = Self.serverError(body) ?? (body.isEmpty ? "Couldn't start the planning agent." : body)
            if isCurrent(client) { ideaAgentErrors[id] = message }
            return message
        } catch {
            return error.localizedDescription
        }
    }

    /// Where graduating would move the idea (the confirm dialog), or the error text.
    func graduatePreview(_ id: String) async -> (preview: GraduateIdeaPreview?, error: String?) {
        guard let client else { return (nil, "Not connected to your Mac.") }
        do {
            return (try await client.graduatePreview(id), nil)
        } catch LanClient.Failure.http(_, let body) {
            return (nil, Self.serverError(body) ?? (body.isEmpty ? "Couldn't reach the idea." : body))
        } catch {
            return (nil, error.localizedDescription)
        }
    }

    /// Graduates a 4/4 idea (`POST /api/ideas/:id/graduate`) and reloads the list. Returns the error text, or the server's
    /// note on a step that failed after the move (the idea is graduated either way).
    func graduateIdea(_ id: String) async -> String? {
        guard let client else { return "Not connected to your Mac." }
        do {
            let r = try await client.graduateIdea(id)
            guard isCurrent(client) else { return nil }
            if var list = ideas, let i = list.firstIndex(where: { $0.id == id }) { list[i] = r.idea; ideas = list }
            await loadIdeas()
            return r.error
        } catch LanClient.Failure.http(_, let body) {
            return Self.serverError(body) ?? (body.isEmpty ? "Couldn't graduate the idea." : body)
        } catch {
            return error.localizedDescription
        }
    }

    /// Opens an idea item's artifact in the viewer. Ideas have no Workspace, so it usually isn't in a loaded list: the
    /// viewer then gets a stand-in (`Artifact.forIdea`) for the same id, which loads the page the same way
    /// (`/api/artifacts/:id/`); its quick actions stay empty, since the stand-in's version matches none.
    func openIdeaArtifact(_ id: String, title: String) {
        // One that is in a list opens like any other, on its current version.
        if let a = artifact(id) { Task { await openArtifact(id, workspaceId: a.workspaceId) }; return }
        viewingArtifact = Artifact.forIdea(id: id, title: title)
    }
}

/// A pairing the server accepted but the phone won't keep (a full-scope token).
struct PairRefused: LocalizedError {
    var errorDescription: String?
}

/// Whose chat a `ChatView` shows. `key` is where it is kept in `MobileStore.chats` (a Workspace agent's under its
/// Workspace id, as before).
enum ChatTarget: Hashable {
    case workspaceAgent(String)
    /// A live Session or Project tab, by Orchestrator id: its Lead agent.
    case session(String)
    /// A closed Session, by `ClosedSession.id`: its transcript, read-only.
    case closed(String)
    /// An idea's planning agent, by idea id (`GET /api/ideas/:id/chat`, `POST …/messages`).
    case idea(String)
    /// The Supervisor (`GET /api/supervisor`, `POST …/messages`); its key is `Supervisor.id`, which `agent:supervisor`
    /// `messages` events land on like a Workspace agent's.
    case supervisor

    var key: String {
        switch self {
        case .workspaceAgent(let ws): return ws
        case .session(let tabId): return "session:\(tabId)"
        case .closed(let id): return "closed:\(id)"
        case .idea(let id): return "idea:\(id)"
        case .supervisor: return Supervisor.id
        }
    }

    var isClosed: Bool { if case .closed = self { return true } else { return false } }
    var isIdea: Bool { if case .idea = self { return true } else { return false } }
    var isSupervisor: Bool { if case .supervisor = self { return true } else { return false } }

    /// The key an idea's uploads go under (`MobileStore.upload`): `idea:` is never the start of a Workspace id.
    static func ideaUploads(_ ideaId: String) -> String { "idea:\(ideaId)" }
    static func isIdeaKey(_ key: String) -> Bool { key.hasPrefix("idea:") }
}

/// An idea to open on the Overview (`MobileStore.ideaFocus`). `token` makes the same idea opened twice a new change.
struct IdeaFocus: Equatable {
    var ideaId: String
    var token = UUID()

    /// `shephrd-mobile://idea/<id>` → the id; nil for any other link.
    static func ideaId(_ url: URL) -> String? {
        guard url.scheme == "shephrd-mobile", url.host?.lowercased() == "idea" else { return nil }
        let id = url.path.hasPrefix("/") ? String(url.path.dropFirst()) : url.path
        return id.isEmpty || id.contains("/") ? nil : id
    }

    /// `--open-idea <id>` on the command line (simulator screenshots), else nil.
    static func launchArgument(_ args: [String] = ProcessInfo.processInfo.arguments) -> IdeaFocus? {
        guard let i = args.firstIndex(of: "--open-idea"), i + 1 < args.count, !args[i + 1].isEmpty else { return nil }
        return IdeaFocus(ideaId: args[i + 1])
    }
}
