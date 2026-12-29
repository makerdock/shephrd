import Foundation

// The headless Workspace agent (one per Workspace, run by the server with the Claude Agent SDK), its Needs-you feed
// and its request ledger. Its chat is an ordinary pane in `transcripts` under the id `agent:<workspaceId>`, so
// `ChatView`, `messages` events and the self-check treat it like any agent.

extension APIClient {
    /// The route of a headless agent: the Workspace agent's, or the Supervisor's (`Supervisor.id` stands in for the
    /// Workspace id, as in its pane `agent:supervisor`; routes `/supervisor/...`, docs/API.md "Supervisor").
    static func agentRoute(_ workspaceId: String) -> String {
        workspaceId == Supervisor.id ? "supervisor" : "workspaces/\(workspaceId)/agent"
    }

    func workspaceAgent(_ workspaceId: String) async throws -> WorkspaceAgentContent {
        try await send(WorkspaceAgentContent.self, "GET", Self.agentRoute(workspaceId))
    }

    /// The agent and one page of its chat (`APIClient.content(paneId:limit:before:)`).
    func workspaceAgent(_ workspaceId: String, limit: Int, before: String?) async throws -> WorkspaceAgentContent {
        try await send(WorkspaceAgentContent.self, "GET", Self.agentRoute(workspaceId), query: Self.pageQuery(limit: limit, before: before))
    }

    /// The first message starts the agent; there is no separate start. `clientId`: the message's own id, the same on
    /// Retry. True when the server already had it (`duplicate`: not sent twice).
    @discardableResult
    func sendToWorkspaceAgent(_ workspaceId: String, text: String, clientId: String? = nil, chips: [CanvasChip] = []) async throws -> Bool {
        let body = WorkspaceAgentMessageRequest(text: text, attachments: nil, clientId: clientId, canvasChips: chips.isEmpty ? nil : chips)
        let data = try await raw("POST", "\(Self.agentRoute(workspaceId))/messages", body: body, timeout: APIClient.slowTimeout)
        return (try? JSONDecoder().decode(MessageSendResult.self, from: data))?.duplicate == true
    }

    func interruptWorkspaceAgent(_ workspaceId: String) async throws {
        try await raw("POST", "\(Self.agentRoute(workspaceId))/interrupt")
    }

    /// 409 when the question was already answered (here or elsewhere).
    func answerWorkspaceAgent(_ workspaceId: String, approvalId: String, key: String) async throws {
        try await raw("POST", "\(Self.agentRoute(workspaceId))/approval", body: ["approvalId": approvalId, "key": key])
    }

    func attention(_ workspaceId: String) async throws -> [AttentionItem] {
        try await send(DefaultEmpty<AttentionItem>.self, "GET", "workspaces/\(workspaceId)/attention").wrappedValue
    }

    func dismissAttention(id: String) async throws {
        try await raw("POST", "attention/dismiss", body: ["id": id])
    }

    /// `GET /attention/pr-status?id=`: the card again with its PR read fresh (≤ 15 s old on the server).
    func attentionPrStatus(id: String) async throws -> AttentionItem {
        try await send(AttentionPrStatus.self, "GET", "attention/pr-status", query: [URLQueryItem(name: "id", value: id)], timeout: APIClient.slowTimeout).item
    }

    /// `POST /attention/fix`: "Fix conflicts" / "Fix checks" (a closed Session is reopened first).
    func fixAttention(id: String, problem: AttentionFixProblem) async throws -> AttentionFixResult {
        try await send(AttentionFixResult.self, "POST", "attention/fix", body: ["id": id, "problem": problem.rawValue], timeout: APIClient.slowTimeout)
    }

    /// Squash-merges the item's PR. `url` pins the PR the confirm showed (the server refuses any other). Returns the
    /// server's `output`.
    func mergeAttention(id: String, url: String?, anyway: Bool = false) async throws -> String {
        struct Out: Decodable { var output: String?; var error: String? }
        // `anyway` is sent only when true: the server reads anything else as a plain Merge.
        struct Body: Encodable { var id: String; var url: String?; var anyway: Bool? }
        let body = Body(id: id, url: url, anyway: anyway ? true : nil)
        let out = try await send(Out.self, "POST", "attention/merge", body: body, timeout: APIClient.slowTimeout)
        return out.output ?? out.error ?? "Merged"
    }

    /// Reopen a closed Project or Session: a new tab, same folder, same agent conversation. Returns the new tab's id.
    @discardableResult
    func reopenClosed(id: String) async throws -> String? {
        struct Out: Decodable { var tabId: String? }
        let data = try await raw("POST", "closed-sessions/\(id)/reopen", timeout: APIClient.slowTimeout)
        return (try? JSONDecoder().decode(Out.self, from: data))?.tabId
    }

    /// One closed Session, however old (`GET /closed-sessions/:id`); 404 when it was reopened since.
    func closedSession(id: String) async throws -> ClosedSession {
        try await send(ClosedSession.self, "GET", "closed-sessions/\(id)")
    }

    func requests(_ workspaceId: String) async throws -> [RequestRecord] {
        try await send(DefaultEmpty<RequestRecord>.self, "GET", "workspaces/\(workspaceId)/requests").wrappedValue
    }
}

extension AppStore {
    // MARK: Identity

    static func agentPane(_ workspaceId: String) -> String { "agent:\(workspaceId)" }

    static func workspaceId(ofAgentPane paneId: String) -> String? {
        paneId.hasPrefix("agent:") ? String(paneId.dropFirst("agent:".count)) : nil
    }

    func agentState(_ workspaceId: String) -> WorkspaceAgentState {
        workspaceAgents[workspaceId] ?? workspaces.first { $0.id == workspaceId }?.workspaceAgent ?? .off(workspaceId)
    }

    func openWorkspaceAgent(_ workspaceId: String) {
        selectedWorkspaceId = workspaceId
        voice = nil
        tabByWorkspace[workspaceId] = .workspaceAgent
        showSidebarTab(.workspaces)
    }

    /// The PR a `ready-for-review` Project is waiting on: an open PR in its plan (or its final PR), else the newest PR
    /// the ledger links to its request.
    func reviewPR(for o: Orchestrator) -> Int? {
        if let plan = plan(for: o) {
            if let pr = plan.pullRequests.first(where: { [.draft, .review, .approved].contains($0.state) }) { return pr.number }
            if let f = plan.finalPr, f.state != .merged, f.state != .closed { return f.number }
        }
        if let rid = o.session?.requestId,
           let r = requests[o.workspaceId]?.first(where: { $0.id == rid }), let n = r.prs.last?.number { return n }
        return nil
    }

    /// Sessions the agent spawned (Projects with `session`), and how many are working.
    func sessions(in ws: Workspace) -> [Orchestrator] { ws.orchestrators.filter { $0.session != nil } }

    // MARK: Chat

    /// False when the chat couldn't be read (the server wasn't reachable).
    @discardableResult
    func loadAgent(workspaceId: String) async -> Bool {
        guard !demo else { return true }
        if workspaceId == Supervisor.id { return await loadSupervisor() }
        do {
            let r = try await api.workspaceAgent(workspaceId, limit: Self.chatPageSize, before: nil)
            recordSkipped(type: "GET /workspaces/\(workspaceId)/agent")
            workspaceAgents[workspaceId] = r.agent
            let pane = r.paneId ?? AppStore.agentPane(workspaceId)
            if case .transcript(let sessionId, let messages)? = r.content {
                applyNewestPage(messages, sessionId: sessionId, page: r.page, into: pane)
            }
            return true
        } catch {
            report(error)
            return false
        }
    }

    /// Called by `send` for `agent:` panes: the pending bubble is already shown.
    func sendToAgent(workspaceId: String, text: String, pendingId: String, chips: [CanvasChip] = []) {
        let pane = AppStore.agentPane(workspaceId)
        var a = agentState(workspaceId)
        if a.status == .off || a.status == .idle { a.status = .starting }
        workspaceAgents[workspaceId] = a
        if demo {
            DemoData.reply(to: text, in: pane, store: self)
            return
        }
        pendingWire[pendingId] = text
        Task {
            do {
                try await api.sendToWorkspaceAgent(workspaceId, text: text, clientId: pendingId, chips: chips)
                scheduleConfirm(pendingId, workspaceId: workspaceId)
            } catch {
                // Not dropped: a restart or a respawn is what this usually is. It shows "Not sent" with the reason and Retry,
                // and is sent again once by itself when the server is back (same id: never twice).
                failSend(pendingId, error)
            }
        }
    }

    /// The send request itself failed: the bubble stays as "Not sent: <why>". Transient failures (the server
    /// was unreachable or restarting, a 5xx, a timeout) are tried once more by themselves, on the next reconnect or in a few seconds.
    func failSend(_ id: String, _ error: Error) {
        guard (error as? URLError)?.code != .cancelled else { return }
        pendingReason[id] = error.localizedDescription
        pendingFailed.insert(id)
        DevTrace.log(.warn, "send \(id.prefix(8)) not delivered: \(error.localizedDescription)")
        if Self.isTransient(error), !autoRetried.contains(id), case .online = connection {
            Task { [weak self] in
                try? await Task.sleep(for: AppStore.autoRetryDelay)
                await MainActor.run { self?.retryFailedPending(only: id) }
            }
        }
    }

    /// A failure a second try can fix: no answer at all, or the server's own "try again" statuses.
    static func isTransient(_ error: Error) -> Bool {
        if error is URLError { return true }
        if case APIClient.APIError.http(let status, _) = error { return [408, 425, 429, 500, 502, 503, 504].contains(status) }
        return false
    }

    static let autoRetryDelay: Duration = .seconds(4)

    /// Sends the failed pending messages again, each once: on a reconnect, or (`only`) a few seconds after a transient failure.
    /// The same id goes with it, so one the server did take is answered as a duplicate and not typed twice.
    func retryFailedPending(only: String? = nil) {
        for (pane, list) in pending {
            for m in list where pendingFailed.contains(m.id) && !autoRetried.contains(m.id) && (only == nil || only == m.id) {
                autoRetried.insert(m.id)
                DevTrace.log(.info, "retrying send \(m.id.prefix(8)) once")
                retryPending(m.id, paneId: pane)
            }
        }
    }

    // MARK: Pending messages

    /// How long a message to the Workspace agent may go without coming back in its chat before it shows as not delivered.
    static let confirmTimeout: Duration = .seconds(25)

    private func isPending(_ id: String, workspaceId: String) -> Bool {
        pending[AppStore.agentPane(workspaceId)]?.contains { $0.id == id } == true
    }

    private func scheduleConfirm(_ id: String, workspaceId: String) {
        Task { [weak self] in
            try? await Task.sleep(for: AppStore.confirmTimeout)
            await self?.confirm(id, workspaceId: workspaceId)
        }
    }

    /// Still pending after `confirmTimeout`: read the chat again (the echo may have come while the event stream was
    /// down). Still missing, it waits on while the agent is busy (it takes messages between steps), else, or when the
    /// server can't be reached to tell, it shows as not delivered, with Retry and Dismiss.
    private func confirm(_ id: String, workspaceId: String) async {
        guard isPending(id, workspaceId: workspaceId), !pendingFailed.contains(id) else { return }
        let reached = await loadAgent(workspaceId: workspaceId)
        guard isPending(id, workspaceId: workspaceId) else { pendingWire[id] = nil; return }
        let status = agentState(workspaceId).status
        if reached && (status == .working || status == .starting || status == .waiting) { return scheduleConfirm(id, workspaceId: workspaceId) }
        // Sent (the server answered ok), but the chat never showed it: not "Not sent", so no reason on it.
        pendingReason[id] = nil
        pendingFailed.insert(id)
    }

    /// Retry on a message not delivered: sent again under the same id, so the server doesn't take it twice if it did
    /// arrive (then the chat is read again for its echo).
    func retryPending(_ id: String, paneId: String) {
        guard let text = pendingWire[id] else { return }
        let wireChips = (pendingChips[id] ?? []).map(\.chip)
        pendingFailed.remove(id)
        pendingReason[id] = nil
        // A Session's Lead or a Worker: its own pane, until its echo comes back in that chat.
        if let target = pendingTarget[id] {
            Task {
                do {
                    let duplicate = try await api.prompt(paneId: target, text: text, clientId: id)
                    if duplicate { await loadContent(paneId: paneId) }
                } catch {
                    if pending[paneId]?.contains(where: { $0.id == id }) == true { failSend(id, error) }
                }
            }
            return
        }
        guard let workspaceId = AppStore.workspaceId(ofAgentPane: paneId) else { return }
        Task {
            do {
                let duplicate = try await api.sendToWorkspaceAgent(workspaceId, text: text, clientId: id, chips: wireChips)
                scheduleConfirm(id, workspaceId: workspaceId)
                if duplicate { await loadAgent(workspaceId: workspaceId) }
            } catch {
                if isPending(id, workspaceId: workspaceId) { failSend(id, error) }
            }
        }
    }

    /// Takes a chip off a message that was not delivered (the server refused it): Retry sends the rest.
    func removePendingChip(_ chip: ComposerChip, from id: String) {
        pendingChips[id]?.removeAll { $0 == chip }
        if pendingChips[id]?.isEmpty == true { pendingChips[id] = nil }
    }

    /// "Send without canvases": the same words under the same id, with no chips.
    func retryWithoutChips(_ id: String, paneId: String) {
        pendingChips[id] = nil
        retryPending(id, paneId: paneId)
    }

    /// Dismiss on a message not delivered: the bubble goes away (nothing is sent).
    func dismissPending(_ id: String, paneId: String) {
        pending[paneId]?.removeAll { $0.id == id }
        pendingFailed.remove(id)
        pendingReason[id] = nil
        pendingTarget[id] = nil
        autoRetried.remove(id)
        pendingWire[id] = nil
        pendingChips[id] = nil
        pendingSends[id] = nil
    }

    /// The chats with a message still waiting for its echo, read again (an event stream reconnect).
    func reloadPendingChats() async {
        for (pane, list) in pending where !list.isEmpty { await loadContent(paneId: pane) }
        // What is still failed after that read (its echo did not turn up) goes again, once.
        retryFailedPending()
    }

    func interruptAgent(workspaceId: String) {
        if demo { toast = "Stopped (demo)"; return }
        Task { do { try await api.interruptWorkspaceAgent(workspaceId) } catch { report(error) } }
    }

    /// Answers the agent's own approval (closing a Session with unsaved work, a shell command…).
    func answerApproval(workspaceId: String, approvalId: String, key: String) {
        let cardId = "approval:\(approvalId)"
        hideOptimistically(cardId)
        if demo {
            workspaceAgents[workspaceId]?.approval = nil
            attention[workspaceId]?.removeAll { $0.id == "approval:\(approvalId)" }
            toast = "Answered (demo)"
            return
        }
        answeringApproval.insert(approvalId)
        Task {
            defer { answeringApproval.remove(approvalId) }
            do {
                try await api.answerWorkspaceAgent(workspaceId, approvalId: approvalId, key: key)
                if workspaceAgents[workspaceId]?.approval?.id == approvalId { workspaceAgents[workspaceId]?.approval = nil }
            } catch APIClient.APIError.http(let status, _) where status == 409 {
                // Answered elsewhere: the card stays hidden.
                toast = "That question was already answered."
                if workspaceAgents[workspaceId]?.approval?.id == approvalId { workspaceAgents[workspaceId]?.approval = nil }
                await loadAgent(workspaceId: workspaceId)
            } catch { unhide(cardId); report(error) }
        }
    }

    // MARK: Needs you

    /// What the column shows: the server's list minus what was just dismissed here.
    func attentionItems(_ workspaceId: String) -> [AttentionItem] {
        (attention[workspaceId] ?? []).filter { !dismissedAttention.contains($0.id) && optimisticHidden[$0.id] == nil }
    }

    /// Runs `change` (anything that adds or removes cards) and keeps the card on screen: pinned by id, so a card that
    /// arrives or goes elsewhere in the list never swaps it; only when it is itself gone does the next one (else the
    /// previous) take its place (`NeedsKeyboard.settle`).
    func settlingAttention(_ workspaceId: String, _ change: () -> Void) {
        let before = attentionItems(workspaceId).map(\.id)
        change()
        let after = attentionItems(workspaceId).map(\.id)
        let current = NeedsKeyboard.settle(current: attentionCurrent[workspaceId], before: before, after: after)
        if attentionCurrent[workspaceId] != current { attentionCurrent[workspaceId] = current }
    }

    func attentionCount(_ workspaceId: String) -> Int { attentionItems(workspaceId).count }

    /// Replaces the list, keeping the item on top the same (by id) when it is still there.
    func setAttention(_ items: [AttentionItem], for workspaceId: String) {
        let ids = Set(items.map(\.id))
        dismissedAttention = dismissedAttention.filter { ids.contains($0) }
        // An answered/replied card: gone from the list → confirmed; still listed after 2 s → show it again.
        let now = Date()
        optimisticHidden = optimisticHidden.filter { id, at in ids.contains(id) && now.timeIntervalSince(at) < 2 }
        settlingAttention(workspaceId) { attention[workspaceId] = items }
        // The feed re-reads its PRs every minute: the freshest status the chat's PR cards can get.
        for pr in items.compactMap(\.pr) {
            prStatus[pr.url] = pr
            prStatusAt[pr.url] = now
        }
        // A reply to a card that went away (answered, merged) is dropped.
        for (pane, d) in replyDrafts where d.item?.workspaceId == workspaceId && !ids.contains(d.ref.id) { replyDrafts[pane] = nil }
    }

    func loadAttention(workspaceId: String) async {
        guard !demo else { return }
        do {
            let items = try await api.attention(workspaceId)
            recordSkipped(type: "GET /workspaces/\(workspaceId)/attention")
            setAttention(items, for: workspaceId)
        } catch {
            if attention[workspaceId] == nil { attention[workspaceId] = [] }
        }
        await loadSnoozed(workspaceId: workspaceId)
        await loadCleared(workspaceId: workspaceId)
        await loadRecovering(workspaceId: workspaceId)
    }

    func currentAttentionIndex(_ workspaceId: String) -> Int {
        let items = attentionItems(workspaceId)
        guard let id = attentionCurrent[workspaceId], let i = items.firstIndex(where: { $0.id == id }) else { return 0 }
        return i
    }

    func pageAttention(_ workspaceId: String, by delta: Int) {
        let items = attentionItems(workspaceId)
        guard let i = NeedsKeyboard.step(from: currentAttentionIndex(workspaceId), by: delta, count: items.count) else { return }
        attentionCurrent[workspaceId] = items[i].id
    }

    func dismiss(_ item: AttentionItem) {
        settlingAttention(item.workspaceId) { dismissedAttention.insert(item.id) }
        if demo { return }
        Task {
            do { try await api.dismissAttention(id: item.id) } catch {
                dismissedAttention.remove(item.id)
                report(error)
            }
        }
    }

    /// Hides a card the user just acted on (answer, reply) until the server's next list confirms it.
    func hideOptimistically(_ id: String) {
        let ws = attention.first { $0.value.contains { $0.id == id } }?.key
        if let ws { settlingAttention(ws) { optimisticHidden[id] = Date() } } else { optimisticHidden[id] = Date() }
    }

    func unhide(_ id: String) { optimisticHidden[id] = nil }

    /// Where a PR card reads its merge progress: the PR URL (shared by the Needs-you card and the chat card), else the item.
    static func mergeKey(_ item: AttentionItem) -> String { item.pr?.url ?? item.id }

    /// Squash-merges after the card's inline confirm (`MergeControl`). Progress and the result show on the card through
    /// `mergeProgress`; a merged Needs-you card stays up briefly with its ✓ before the list drops it.
    func merge(_ item: AttentionItem, anyway: Bool = false) {
        let key = Self.mergeKey(item)
        guard mergeProgress[key] != .merging else { return }
        mergeProgress[key] = .merging
        Task {
            if demo {
                try? await Task.sleep(for: .milliseconds(800))
                mergeProgress[key] = .merged
                if let url = item.pr?.url { prStatus[url]?.state = "merged" }
                try? await Task.sleep(for: .seconds(1.5))
                dismissedAttention.insert(item.id)
                return
            }
            mergeFailures[key] = nil
            do {
                _ = try await api.mergeAttention(id: item.id, url: item.pr?.url, anyway: anyway)
                mergeProgress[key] = .merged
                try? await Task.sleep(for: .seconds(1.5))
                await loadAttention(workspaceId: item.workspaceId)
                if let url = item.pr?.url { await refreshPRs([url], force: true) }
            } catch APIClient.APIError.http(_, let body) {
                // One plain line on the card; `gh`'s words only under Details; the card as GitHub sees it now.
                let e = (try? JSONDecoder().decode(AttentionMergeError.self, from: Data(body.utf8)))
                    ?? AttentionMergeError(error: "Couldn't merge. Try again.", detail: body.isEmpty ? nil : body, item: nil)
                failMerge(key, e)
            } catch {
                failMerge(key, AttentionMergeError(error: "Couldn't reach the server. Try again.", detail: error.localizedDescription, item: nil))
            }
        }
    }

    /// A refused or failed merge: the line and its Details, the card as re-read, and Retry only while it could still
    /// merge (a conflicting or merged PR shows Fix conflicts or ✓ Merged instead).
    func failMerge(_ key: String, _ e: AttentionMergeError) {
        if let fresh = e.item { replaceAttentionItem(fresh) }
        // An agent has it, or the card itself now says what to do (RecoveryViews.swift): no error line, no Retry.
        if e.item?.prSettled == true || e.recoveryId != nil {
            mergeFailures[key] = nil
            mergeProgress[key] = nil
            return
        }
        mergeFailures[key] = MergeFailure(message: e.error, detail: e.detail)
        mergeProgress[key] = (e.item.map(\.canMerge) ?? true) ? .failed(e.error) : nil
    }

    /// One card as the server sent it again (`pr-status`, a merge error), in place; its PR feeds the chat's PR cards.
    func replaceAttentionItem(_ item: AttentionItem) {
        guard var list = attention[item.workspaceId], let i = list.firstIndex(where: { $0.id == item.id }) else { return }
        list[i] = item
        attention[item.workspaceId] = list
        if let pr = item.pr {
            prStatus[pr.url] = pr
            prStatusAt[pr.url] = Date()
        }
    }

    /// A card with a PR came into view, or the app came to the front: ask the server to read the PR again (it serves
    /// a read ≤ 15 s old and pushes the change to every app). At most every 5 s per card unless `force`.
    func refreshCardPr(_ item: AttentionItem, force: Bool = false) async {
        guard !demo, item.pr != nil else { return }
        let now = Date()
        // A forced read still joins one asked in the last second (the card's .task and the app coming to the front fire together).
        if let at = prStatusAskedAt[item.id], now.timeIntervalSince(at) < (force ? 1 : 5) { return }
        prStatusAskedAt[item.id] = now
        guard let fresh = try? await api.attentionPrStatus(id: item.id) else { return }
        replaceAttentionItem(fresh)
        if fresh.prSettled { mergeFailures[Self.mergeKey(fresh)] = nil }
    }

    /// An option on an `approval` (the Workspace agent's question) or `blocked` (a Session's prompt) item.
    func answer(_ item: AttentionItem, optionIndex: Int) {
        guard optionIndex < item.options.count else { return }
        let option = item.options[optionIndex]
        switch item.kind {
        case .approval where item.isChatDecision:
            // A decision asked in an agent's chat (the Workspace agent's, or a Session's): the button sends its reply as
            // a chat message tagged with the card to that chat, and the server resolves the card when it arrives
            // (chat-cards.ts `matchReply`), collapsing the buttons under the message too.
            guard let text = item.chatReply(optionIndex: optionIndex), let pane = item.chat?.anchor.paneId else { return }
            hideOptimistically(item.id)
            if let r = item.requestId { decisionPicks[r] = option.key }
            if demo { toast = "Sent \(option.label) (demo)"; return }
            send(text, to: pane, showIn: pane)
            let to = item.orchestratorId.flatMap(orchestrator).flatMap { $0.isWorkspaceAgent ? nil : $0.displayName } ?? (item.workspaceId == Supervisor.id ? "the Supervisor" : "the Workspace agent")
            toast = "Sent “\(option.label)” to \(to)"
        case .approval:
            let approvalId = item.id.hasPrefix("approval:") ? String(item.id.dropFirst("approval:".count)) : item.id
            answerApproval(workspaceId: item.workspaceId, approvalId: approvalId, key: option.key)
        case .blocked:
            guard let pane = item.paneId else { return }
            hideOptimistically(item.id)
            if demo { toast = "Answered \(option.label) (demo)"; return }
            answering.insert(pane)
            let expect = question(of: item)
            Task {
                defer { answering.remove(pane) }
                do {
                    try await api.answerPrompt(paneId: pane, optionIndex: optionIndex, expect: expect)
                    prompts[pane] = nil
                    answeredAt[pane] = Date()
                } catch APIClient.APIError.http(let status, _) where status == 409 {
                    unhide(item.id)
                    toast = "The question changed. Here is the new one."
                    await loadAttention(workspaceId: item.workspaceId)
                } catch { unhide(item.id); report(error) }
            }
        default:
            break
        }
    }

    /// A `blocked` item's title is "<name>: <question>"; the question is what the server matches as `expect`.
    func question(of item: AttentionItem) -> String {
        if let o = item.orchestratorId.flatMap(orchestrator), item.title.hasPrefix(o.name + ": ") {
            return String(item.title.dropFirst(o.name.count + 2))
        }
        if let r = item.title.range(of: ": ") { return String(item.title[r.upperBound...]) }
        return item.title
    }

    func openAttention(_ item: AttentionItem) {
        if let o = item.orchestratorId, orchestrator(o) != nil { jump(to: o) }
        else if let closedId = item.closedId { openClosedCard(closedId, workspaceId: item.workspaceId) }
        else if let url = item.pr?.url, let u = URL(string: url) { open(u) }
    }

    /// Whether a card's Open goes anywhere: its live tab, its closed Session's transcript, or its PR. No dead buttons.
    func canOpenSession(_ item: AttentionItem) -> Bool {
        if let o = item.orchestratorId, orchestrator(o) != nil { return true }
        return item.closedId != nil
    }

    /// The label for a card's Open: a live Session or tab, or a closed one's transcript.
    func openLabel(_ item: AttentionItem) -> String {
        if let o = item.orchestratorId.flatMap(orchestrator) { return o.session != nil ? "Open session" : "Open its tab" }
        return item.closedId != nil ? "Open transcript" : "Open"
    }

    /// A closed Session's transcript (read-only, with Reopen), as the todo list opens it; by id when `state` has no row.
    func openClosedCard(_ closedId: String, workspaceId: String) {
        // Not in `state` (its list is capped): read it, and the page shows it when it lands.
        Task { await loadClosed(closedId, workspaceId: workspaceId) }
        if let closed = closedSession(closedId) { openClosed(closed); return }
        selectedWorkspaceId = workspaceId
        showOverview = false
        voice = nil
        tabByWorkspace[workspaceId] = .closed(closedId)
        showSidebarTab(.workspaces)
    }

    /// "Fix conflicts" / "Fix checks" on a card whose PR conflicts or fails checks: the Session is asked to fix it (and
    /// the card waits for its next turn, `phase.ts` handed-off). A live Session, or a closed one to reopen.
    func canFix(_ item: AttentionItem) -> Bool {
        guard item.fixProblem != nil, !item.prSettled else { return false }
        return item.orchestratorId.flatMap(orchestrator) != nil || item.closedId != nil
    }

    /// Kept for callers that only know about checks.
    func canFixChecks(_ item: AttentionItem) -> Bool { item.blockedByChecks && canFix(item) }

    /// Sends the card's Fix (`POST /attention/fix`); the server reopens a closed Session first. `fixing` holds the
    /// card's id meanwhile, for the button's spinner.
    func fix(_ item: AttentionItem) {
        guard let problem = item.fixProblem else { return }
        let what = problem == .conflicts ? "fix the conflicts" : "fix the checks"
        if demo { toast = "Asked the Session to \(what) (demo)"; return }
        fixing.insert(item.id)
        Task {
            defer { fixing.remove(item.id) }
            do {
                let out = try await api.fixAttention(id: item.id, problem: problem)
                let name = item.orchestratorId.flatMap(orchestrator)?.displayName ?? "the Session"
                toast = out.reopened ? "Reopened \(name) to \(what)" : "Asked \(name) to \(what)"
            } catch APIClient.APIError.http(_, let body) {
                struct E: Decodable { var error: String? }
                toast = (try? JSONDecoder().decode(E.self, from: Data(body.utf8)))?.error ?? "Couldn't send it. Try again."
                await refreshCardPr(item, force: true)
            } catch { report(error) }
        }
    }

    func fixChecks(_ item: AttentionItem) { fix(item) }

    /// Goes through the agent (its Close check asks before anything could be lost).
    func closeSession(_ item: AttentionItem) {
        let name = item.orchestratorId.flatMap(orchestrator).map(\.displayName) ?? item.title
        send("Close the session \(name); its request is done.", to: AppStore.agentPane(item.workspaceId), showIn: AppStore.agentPane(item.workspaceId))
    }

    /// The composer's reply mode: "Re: <title> (<kind> <id>) — <text>".
    func replyText(_ text: String, to item: AttentionItem) -> String {
        ReplyDraft(item: item, toWorkspaceAgent: true).wireText(text)
    }

    // MARK: Ledger

    func loadRequests(workspaceId: String) async {
        guard !demo else { return }
        do {
            requests[workspaceId] = try await api.requests(workspaceId)
            recordSkipped(type: "GET /workspaces/\(workspaceId)/requests")
        } catch { report(error) }
    }

    /// Re-reads the ledger after the agent's turn (debounced; only for a Workspace whose ledger was opened).
    func scheduleRequests(workspaceId: String) {
        guard requests[workspaceId] != nil, !demo else { return }
        Task { await loadRequests(workspaceId: workspaceId) }
    }
}

// MARK: - Automations: reminders and routines (docs/API.md "Automations: reminders and routines")

extension APIClient {
    /// `for` is a duration ("1h", "3d") or a moment ("tomorrow 9am").
    func snoozeReminder(id: String, for duration: String) async throws {
        try await raw("POST", "reminders/\(id)/snooze", body: ["for": duration])
    }

    /// Cancels a reminder; the built-in health check is paused instead.
    func cancelReminder(id: String) async throws {
        try await raw("POST", "reminders/\(id)/cancel")
    }

    /// Pause/resume (`enabled`) or reschedule (`when`, e.g. "every 4h"). Omitted fields stay as they are.
    func updateReminder(id: String, enabled: Bool? = nil, when: String? = nil) async throws {
        struct Patch: Encodable { var enabled: Bool?; var when: String? }
        try await raw("PATCH", "reminders/\(id)", body: Patch(enabled: enabled, when: when))
    }

    func cancelRoutine(id: String) async throws {
        try await raw("POST", "routines/\(id)/cancel")
    }

    /// `GET /workspaces/:id/scheduler/:kind/:itemId/runs`: one reminder's or routine's run log, newest first. `before` is
    /// the previous page's `nextBefore`.
    func schedulerRuns(workspaceId: String, kind: SchedulerKind, itemId: String, before: Int? = nil, limit: Int = 20) async throws -> SchedulerRunPage {
        var query = [URLQueryItem(name: "limit", value: String(limit))]
        if let before { query.append(URLQueryItem(name: "before", value: String(before))) }
        return try await send(SchedulerRunPage.self, "GET", "workspaces/\(workspaceId)/scheduler/\(kind.rawValue)/\(itemId)/runs", query: query)
    }
}

extension AppStore {
    /// The Workspace's "Automations" section; nil (an older server) reads as empty.
    func scheduled(_ workspace: Workspace) -> ScheduledItems { workspace.scheduled ?? ScheduledItems() }

    /// Runs one Automations action; `label` is imperative ("Snooze Coinbase backfill for 1 hour"). The list refreshes from the next `state` event, so there is nothing to reload here.
    /// `onError` lets the view undo an optimistic hide. A 400 shows the server's `{error}` text.
    func scheduledAction(_ label: String, onError: (() -> Void)? = nil, _ op: @escaping @Sendable (APIClient) async throws -> Void) {
        if demo { toast = "\(label) (demo)"; return }
        let api = self.api
        Task {
            do { try await op(api) } catch APIClient.APIError.http(_, let body) {
                struct E: Decodable { var error: String? }
                onError?()
                toast = "Couldn't \(label.prefix(1).lowercased() + label.dropFirst()): \((try? JSONDecoder().decode(E.self, from: Data(body.utf8)))?.error ?? body)"
            } catch {
                onError?()
                report(error)
            }
        }
    }

    func snooze(_ r: Reminder, for duration: String, label: String) {
        scheduledAction("Snooze \(r.title) \(label)") { try await $0.snoozeReminder(id: r.id, for: duration) }
    }

    func cancel(_ r: Reminder, onError: (() -> Void)? = nil) {
        scheduledAction("Cancel \(r.title)", onError: onError) { try await $0.cancelReminder(id: r.id) }
    }

    func setEnabled(_ r: Reminder, _ enabled: Bool) {
        scheduledAction(enabled ? "Resume \(r.title)" : "Pause \(r.title)") { try await $0.updateReminder(id: r.id, enabled: enabled) }
    }

    func reschedule(_ r: Reminder, when: String) {
        scheduledAction("Run \(r.title) \(when)") { try await $0.updateReminder(id: r.id, when: when) }
    }

    func cancel(_ r: Routine, onError: (() -> Void)? = nil) {
        scheduledAction("Cancel \(r.title)", onError: onError) { try await $0.cancelRoutine(id: r.id) }
    }
}
