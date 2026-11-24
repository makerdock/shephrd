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
    /// A Session chat whose agent has no transcript (`ChannelContent.terminal`), by `ChatTarget.key`: its screen text.
    private(set) var terminals: [String: String] = [:]
    /// Which open Session chat (`ChatTarget.key`) a pane's `messages` events go to: its Lead pane, from `SessionChat`.
    @ObservationIgnored private var sessionPanes: [String: String] = [:]
    /// A pending message's quote, by chat (`ChatTarget.key`) and its text (the words after the reply header), so its bubble shows it.
    private(set) var sendingQuotes: [String: [String: ReplyRef]] = [:]
    /// Per chat (`ChatTarget.key`; a Workspace agent's is its Workspace id): the message or Needs-you card the composer is replying to (swipe or long-press → Reply).
    var replyDrafts: [String: ReplyDraft] = [:]
    /// A message is being swiped to reply: the project pager holds still so the swipe doesn't change project.
    var swipingMessage = false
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
    /// A tapped notification's card (`openCard`, Push.swift): `ProjectsHome` selects the project and opens its Needs you
    /// on that card, then clears it.
    var cardFocus: CardFocus?
    /// Text the inbox's Reply wants in a project's composer ("@Session "), taken (and cleared) by `ChatView`.
    var replySeed: [String: String] = [:]
    /// A choice picked under a chat message, by decision request id, until the server's copy of the message shows it.
    private(set) var decisionPicks: [String: String] = [:]
    /// Hook-held prompts (`PendingPrompt`) being answered, and those answered here, hidden until the state drops them.
    private(set) var answeringPrompts: Set<String> = []
    private(set) var answeredPrompts: Set<String> = []
    /// A card's Merge after its confirm tap, by PR URL (a PR can be on more than one card): merging, merged, or the error.
    private(set) var merges: [String: CardMerge] = [:]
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
        cardFocus = nil
        replySeed = [:]
        replyDrafts = [:]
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
                let echoed = pending.remove(at: i)
                sending[workspaceId] = pending
                if !pending.contains(echoed) { sendingQuotes[workspaceId]?[echoed] = nil }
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
        do {
            try await client.mergeAttention(id: item.id, url: url)
            merges[url] = .merged
            try? await Task.sleep(for: .seconds(1.5))
            if let items = try? await client.attention(item.workspaceId) { attention[item.workspaceId] = items }
        } catch LanClient.Failure.http(_, let message) {
            merges[url] = .failed(message)
        } catch {
            merges[url] = .failed(error.localizedDescription)
        }
    }

    /// Clears a failed merge so the card offers Merge again.
    func clearMerge(_ item: AttentionItem) {
        if let url = item.pr?.url, case .failed? = merges[url] { merges[url] = nil }
    }

    /// Opens an artifact by id in the viewer, reading its Workspace's list first when it isn't loaded.
    func openArtifact(_ id: String, workspaceId: String) async {
        if artifact(id) == nil { await loadArtifacts(workspaceId) }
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

    // MARK: Session chat (a todo's Session page)

    /// Opens a chat at its newest page: the Workspace agent's (`loadChat(_ workspaceId:)`), a live Session's Lead, or a
    /// closed Session's transcript (read-only). A Session chat then stays live through `messages` for its Lead pane.
    func loadChat(_ target: ChatTarget) async {
        if case .workspaceAgent(let ws) = target { return await loadChat(ws) }
        guard let client else { return }
        let key = target.key
        do {
            guard let (content, page) = try await sessionPage(target, client: client, before: nil) else { return }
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
            } else {
                upsert(key, messages)
            }
        } catch LanClient.Failure.http(404, _) where target.isClosed {
            chats[key] = [] // no transcript was kept for it: the page says so
        } catch {
            fail(error)
        }
    }

    /// "Show earlier" in any chat.
    func loadOlder(_ target: ChatTarget) async {
        if case .workspaceAgent(let ws) = target { return await loadOlder(ws) }
        let key = target.key
        guard let client, let page = chatPages[key], page.hasMore, let cursor = page.cursor, !loadingOlder.contains(key) else { return }
        loadingOlder.insert(key)
        defer { loadingOlder.remove(key) }
        do {
            guard let (content, next) = try await sessionPage(target, client: client, before: cursor) else { return }
            if case .transcript(_, let messages) = content { upsert(key, messages) }
            chatPages[key] = next ?? TranscriptPage(cursor: nil, hasMore: false)
        } catch {
            fail(error)
        }
    }

    private func sessionPage(_ target: ChatTarget, client: LanClient, before: String?) async throws -> (ChannelContent, TranscriptPage?)? {
        switch target {
        case .workspaceAgent:
            return nil
        case .session(let tabId):
            let chat = try await client.sessionChat(tabId, limit: Self.chatPageSize, before: before)
            sessionPanes[chat.paneId] = target.key
            return (chat.content, chat.page)
        case .closed(let id):
            let r = try await client.closedContent(id, limit: Self.chatPageSize, before: before)
            return (r.content, r.page)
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
        case .session(let tabId):
            let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard let client, !text.isEmpty || !attachments.isEmpty else { return false }
            // What the Lead gets (as the server's `withAttachments` writes it), so the pending bubble shows the images.
            // As for the Workspace agent: a reply's echo is its words plus `replyTo`, so wait for those words.
            let reply = ReplyRef.parse(text)
            let shown = [reply?.text ?? text, attachments.joined(separator: "\n")].filter { !$0.isEmpty }.joined(separator: "\n\n")
            sending[target.key, default: []].append(shown)
            if let reply { sendingQuotes[target.key, default: [:]][shown] = reply.ref }
            do {
                try await client.sendToSession(tabId, text: text, attachments: attachments)
                return true
            } catch {
                sending[target.key]?.removeAll { $0 == shown }
                fail(error)
                return false
            }
        case .closed:
            return false
        }
    }

    /// Reopening a closed Session isn't a phone route (it starts an agent): the Workspace agent is asked, as you would.
    func askToReopen(_ closed: ClosedSession) async {
        await send(closed.workspaceId, text: "Reopen the closed Session \"\(closed.name)\" (\(closed.id)) so I can keep working in it.")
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

    /// Sends a message, with any uploaded images (`attachments`: their Mac paths). The pending bubble holds what the
    /// agent will get, the text then each path on its own line (as the server's `withAttachments` writes it), so it shows
    /// the images and is matched to the sent message when it comes back. False when it failed (the composer keeps them).
    @discardableResult
    func send(_ workspaceId: String, text: String, attachments: [String] = []) async -> Bool {
        let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let client, !text.isEmpty || !attachments.isEmpty else { return false }
        // A reply (or a card's `Re:` quick reply) comes back as its words plus `replyTo`: wait for those words.
        let reply = ReplyRef.parse(text)
        let shown = [reply?.text ?? text, attachments.joined(separator: "\n")].filter { !$0.isEmpty }.joined(separator: "\n\n")
        sending[workspaceId, default: []].append(shown)
        if let reply { sendingQuotes[workspaceId, default: [:]][shown] = reply.ref }
        do {
            try await client.sendToWorkspaceAgent(workspaceId, text: text, attachments: attachments)
            return true
        } catch {
            sending[workspaceId]?.removeAll { $0 == shown }
            fail(error)
            return false
        }
    }

    /// Uploads one composer image (`POST /api/workspaces/:id/uploads`).
    func upload(_ workspaceId: String, data: Data, contentType: String, progress: @escaping @Sendable (Double) -> Void) async throws -> UploadedImage {
        guard let client else { throw LanClient.Failure.http(0, "Not connected") }
        return try await client.upload(workspaceId, data: data, contentType: contentType, progress: progress)
    }
}

/// Whose chat a `ChatView` shows. `key` is where it is kept in `MobileStore.chats` (a Workspace agent's under its
/// Workspace id, as before).
enum ChatTarget: Hashable {
    case workspaceAgent(String)
    /// A live Session or Project tab, by Orchestrator id: its Lead agent.
    case session(String)
    /// A closed Session, by `ClosedSession.id`: its transcript, read-only.
    case closed(String)

    var key: String {
        switch self {
        case .workspaceAgent(let ws): return ws
        case .session(let tabId): return "session:\(tabId)"
        case .closed(let id): return "closed:\(id)"
        }
    }

    var isClosed: Bool { if case .closed = self { return true } else { return false } }
}
