import Foundation
import Observation

/// Everything the phone shows, kept live from the Mac: `GET /api/state` once, then `GET /api/events` (SSE), reconnecting
/// with backoff. The Workspace agent's chat is `GET /workspaces/:id/agent` plus `messages` events for pane `agent:<id>`.
@MainActor @Observable
final class MobileStore {
    private(set) var connection: Connection?
    /// Per Workspace: where its loaded chat starts (server pages, newest first).
    var chatPages: [String: TranscriptPage] = [:]
    var loadingOlder: Set<String> = []
    private(set) var state: FleetState?
    /// The event stream is up.
    private(set) var live = false
    var error: String?
    /// Workspace agent chats by Workspace id, oldest first.
    private(set) var chats: [String: [ChatMessage]] = [:]
    private(set) var agents: [String: WorkspaceAgentState] = [:]
    /// Messages sent from this phone that haven't come back in the transcript yet.
    private(set) var sending: [String: [String]] = [:]
    /// HTML artifacts by Workspace id, newest first (`GET /api/artifacts`, then `artifact` events).
    private(set) var artifacts: [String: [Artifact]] = [:]
    /// The artifact open in the viewer.
    var viewingArtifact: Artifact?
    /// A pairing link the app was opened with (camera → QR code), waiting for the user to confirm.
    var pendingLink: PairLink?
    /// "Needs you" by Workspace id, as the Mac's card has it (`GET …/attention` once per Workspace, then `attention` events).
    private(set) var attention: [String: [AttentionItem]] = [:]
    @ObservationIgnored private var loadingAttention = Set<String>()
    /// Where the inbox asked to go: the project page switches to `mode` and the Todo list scrolls to the Session. Cleared
    /// by whichever view acts on it.
    var focus: InboxFocus?
    /// Text the inbox's Reply wants in a project's composer ("@Session "), taken (and cleared) by `ChatView`.
    var replySeed: [String: String] = [:]
    /// A choice picked under a chat message, by decision request id, until the server's copy of the message shows it.
    private(set) var decisionPicks: [String: String] = [:]
    /// The agents' standups by Workspace id (the Overview page: `GET /api/standups`, then `standups` events).
    private(set) var standups: [String: [Standup]] = [:]
    /// A `GET /api/standups` is in flight.
    private(set) var loadingStandups = false

    private(set) var client: LanClient?
    private var stream: Task<Void, Never>?
    /// This phone's APNs token (Push.swift), once iOS hands it over; sent to the Mac on every (re)connect.
    @ObservationIgnored var deviceToken: String?
    /// This phone's push settings on the Mac (`POST /api/lan/push`): nil until registered. ⋯ → Notifications.
    var push: LanPush?

    init() {
        if let saved = ConnectionStore.load() {
            connection = saved
            connect()
        }
    }

    var workspaces: [Workspace] { state?.workspaces ?? [] }

    func workspace(_ id: String) -> Workspace? { workspaces.first { $0.id == id } }

    // MARK: Pairing

    func open(_ url: URL) {
        if let link = PairLink(url) { pendingLink = link }
    }

    func pair(_ link: PairLink, deviceName: String) async throws {
        let unpaired = LanClient(base: link.url, fingerprint: link.fingerprint, token: nil)
        let reply = try await unpaired.pair(code: link.code, deviceName: deviceName)
        let c = Connection(url: link.url, fingerprint: link.fingerprint, token: reply.token, deviceId: reply.deviceId, expiresAt: reply.expiresAt)
        connection = c
        pendingLink = nil
        error = ConnectionStore.save(c) ? nil : "Couldn't save the pairing in the Keychain; you'll need to pair again after quitting."

        connect()
    }

    func unpair() {
        stream?.cancel()
        stream = nil
        client = nil
        ConnectionStore.clear()
        connection = nil
        state = nil
        chats = [:]
        agents = [:]
        attention = [:]
        standups = [:]
        focus = nil
        replySeed = [:]
        artifacts = [:]
        viewingArtifact = nil
        push = nil
        live = false
    }

    // MARK: Live state

    private func connect() {
        guard let connection else { return }
        let client = LanClient(connection)
        self.client = client
        stream?.cancel()
        stream = Task { [weak self] in
            var delay: UInt64 = 1
            while !Task.isCancelled {
                do {
                    let s = try await client.state()
                    self?.state = s
                    self?.error = nil
                    // Every (re)connect re-reads "Needs you": `attention` events only say what changed while the stream was up.
                    self?.loadAttention(s.workspaces.map(\.id))
                    // The Mac may have forgotten the token (a new pairing, a dead token): tell it again.
                    Task { await self?.registerPush() }
                    for try await ev in client.events() {
                        self?.live = true
                        delay = 1
                        self?.apply(ev)
                    }
                } catch LanClient.Failure.unauthorized {
                    self?.live = false
                    self?.error = LanClient.Failure.unauthorized.errorDescription
                    return
                } catch is CancellationError {
                    return
                } catch {
                    self?.error = "Can't reach your Mac: \(error.localizedDescription)"
                }
                self?.live = false
                try? await Task.sleep(nanoseconds: delay * 1_000_000_000)
                delay = min(delay * 2, 15)
            }
        }
    }

    /// Shows a request's failure, except a cancellation. A `.task(id:)` is cancelled whenever its view goes away (a page
    /// swiped off the lazy pager, a tab switched), and that is not a problem with the Mac: stored as `error`, it showed
    /// "cancelled" under every project's Chat / Todo / Artifacts switch until the stream next reconnected.
    func fail(_ error: Error) {
        if Self.isCancellation(error) { return }
        self.error = error.localizedDescription
    }

    static func isCancellation(_ error: Error) -> Bool {
        error is CancellationError || (error as? URLError)?.code == .cancelled
    }

    func refresh() async {
        guard let client else { return }
        do {
            state = try await client.state()
            error = nil
        } catch {
            fail(error)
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
        case .attention(let workspaceId, let items):
            attention[workspaceId] = items
        case .standups(let workspaceId, let list):
            standups[workspaceId] = list
        case .workspaceAgent(let a):
            agents[a.workspaceId] = a
        case .messages(let paneIds, _, let messages):
            for pane in paneIds where pane.hasPrefix("agent:") {
                upsert(String(pane.dropFirst("agent:".count)), messages)
            }
        case .artifact(let a):
            var list = artifacts[a.workspaceId] ?? []
            list.removeAll { $0.id == a.id }
            list.insert(a, at: 0)
            artifacts[a.workspaceId] = list.sorted { $0.updatedAt > $1.updatedAt }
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
            if m.role == .user, var pending = sending[workspaceId], let i = pending.firstIndex(where: { m.text.contains($0) }) {
                pending.remove(at: i)
                sending[workspaceId] = pending
            }
        }
        list.sort { $0.ts < $1.ts }
        if list != chats[workspaceId] { chats[workspaceId] = list }
    }

    // MARK: Needs you

    /// "Needs you" for open Workspaces only (a closed one's last feed is ignored), newest first.
    func needsYou(_ workspaceId: String) -> [AttentionItem] {
        guard workspace(workspaceId) != nil else { return [] }
        return (attention[workspaceId] ?? []).sorted { $0.at > $1.at }
    }

    /// Everything waiting on the user, across every open Workspace.
    var needsYouCount: Int { workspaces.reduce(0) { $0 + needsYou($1.id).count } }

    private func loadAttention(_ ids: [String]) {
        guard let client else { return }
        for id in ids where !loadingAttention.contains(id) {
            loadingAttention.insert(id)
            Task { [weak self] in
                // A failed read leaves the feed unknown (nil), not empty, so the next `state` event tries again.
                let items = try? await client.attention(id)
                self?.loadingAttention.remove(id)
                if let items { self?.attention[id] = items }
            }
        }
    }

    /// Reads one Workspace's feed now and waits for it (a tapped notification's card).
    func loadAttentionNow(_ id: String) async {
        guard let client, let items = try? await client.attention(id) else { return }
        attention[id] = items
    }

    /// A delivered plan/ops/answer card's decision (`POST /api/attention/outcome`, on the LAN allowlist): Approve /
    /// Request changes, Done / Retry, Got it. Returns nil on success (the card goes away) or the error to show.
    func decide(_ item: AttentionItem, _ decision: OutcomeDecisionKind, note: String? = nil) async -> String? {
        guard let client else { return "Not connected to your Mac." }
        do {
            try await client.decideOutcome(id: item.id, decision: decision, note: note)
            attention[item.workspaceId]?.removeAll { $0.id == item.id }
            if let items = try? await client.attention(item.workspaceId) { attention[item.workspaceId] = items }
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    /// Opens an artifact by id in the viewer, reading its Workspace's list first when it isn't loaded.
    func openArtifact(_ id: String, workspaceId: String) async {
        if artifact(id) == nil { await loadArtifacts(workspaceId) }
        if let a = artifact(id) { viewingArtifact = a } else { error = "No artifact \(id)" }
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
        focus = InboxFocus(item)
    }

    /// Reply: go to the project's Chat with the Session mentioned in the composer; the Workspace agent passes it on.
    func reply(to item: AttentionItem) {
        if let name = sessionName(item) { replySeed[item.workspaceId] = "@\(name) " }
        focus = InboxFocus(workspaceId: item.workspaceId, orchestratorId: nil, mode: .chat)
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

    /// Re-reads every Workspace's standups (the Overview page's appear and pull-to-refresh).
    func loadStandups() async {
        guard let client, !loadingStandups else { return }
        loadingStandups = true
        defer { loadingStandups = false }
        do {
            var by: [String: [Standup]] = [:]
            for s in try await client.standups() { by[s.workspaceId, default: []].append(s) }
            standups = by
        } catch LanClient.Failure.unauthorized {
            error = LanClient.Failure.unauthorized.errorDescription
        } catch {
            // Keep the last cards; a failed refresh isn't worth a banner.
        }
    }

    /// Pull-to-refresh on the Overview page: the standups and every Workspace's "Needs you".
    func refreshOverview() async {
        guard let client else { return }
        async let cards: Void = loadStandups()
        for ws in workspaces {
            if let items = try? await client.attention(ws.id) { attention[ws.id] = items }
        }
        await cards
    }

    /// Every card of an open Workspace: waiting on you first, then blocked, then the most recently active.
    var allStandups: [Standup] {
        workspaces.flatMap { standups[$0.id] ?? [] }
            .sorted { a, b in
                if a.needsYou != b.needsYou { return a.needsYou }
                if (a.blocked != nil) != (b.blocked != nil) { return a.blocked != nil }
                return a.lastActiveAt > b.lastActiveAt
            }
    }

    /// Everything waiting on the user across every open Workspace, newest first.
    var allNeedsYou: [AttentionItem] {
        workspaces.flatMap { needsYou($0.id) }.sorted { $0.at > $1.at }
    }

    /// A standup card's tap: its Session in its project's Todo view, or the Workspace agent's Chat.
    func open(_ s: Standup) {
        focus = InboxFocus(workspaceId: s.workspaceId, orchestratorId: s.orchestratorId, mode: s.orchestratorId == nil ? .chat : .todo)
    }

    // MARK: Workspace agent chat

    /// Opens a chat at its newest page. A chat already loaded keeps what it has (switching back is instant) and takes
    /// the newest page in, unless that page doesn't meet it (a gap), which replaces it.
    func loadChat(_ workspaceId: String) async {
        guard let client else { return }
        do {
            let reply = try await client.workspaceAgent(workspaceId, limit: Self.chatPageSize, before: nil)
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
            } else {
                upsert(workspaceId, messages)
            }
        } catch {
            fail(error)
        }
    }

    static let chatPageSize = 60

    /// Whether the server has messages older than the ones loaded.
    func hasOlder(_ workspaceId: String) -> Bool { chatPages[workspaceId]?.hasMore == true }

    /// "Show earlier": the page before the oldest loaded message.
    func loadOlder(_ workspaceId: String) async {
        guard let client, let page = chatPages[workspaceId], page.hasMore, let cursor = page.cursor, !loadingOlder.contains(workspaceId) else { return }
        loadingOlder.insert(workspaceId)
        defer { loadingOlder.remove(workspaceId) }
        do {
            let reply = try await client.workspaceAgent(workspaceId, limit: Self.chatPageSize, before: cursor)
            if case .transcript(_, let messages) = reply.content { upsert(workspaceId, messages) }
            chatPages[workspaceId] = reply.page ?? TranscriptPage(cursor: nil, hasMore: false)
        } catch {
            fail(error)
        }
    }

    // MARK: Artifacts

    func loadArtifacts(_ workspaceId: String) async {
        guard let client else { return }
        do {
            artifacts[workspaceId] = try await client.artifacts(workspaceId)
        } catch {
            fail(error)
        }
    }

    /// An artifact by id from any loaded Workspace (chat chips).
    func artifact(_ id: String) -> Artifact? {
        for list in artifacts.values { if let a = list.first(where: { $0.id == id }) { return a } }
        return nil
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
        state = try await client.state()
        return result.workspaceId
    }

    /// Bytes for an image the Mac serves (`ProjectIcon`'s logo seam); nil when unavailable, so the caller keeps its fallback.
    func imageData(_ url: URL) async -> Data? {
        try? await client?.data(url)
    }

    func send(_ workspaceId: String, text: String) async {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let client, !text.isEmpty else { return }
        sending[workspaceId, default: []].append(text)
        do {
            try await client.sendToWorkspaceAgent(workspaceId, text: text)
        } catch {
            sending[workspaceId]?.removeAll { $0 == text }
            fail(error)
        }
    }
}
