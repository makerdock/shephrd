import Foundation

// The headless Workspace agent (one per Workspace, run by the server with the Claude Agent SDK), its Needs-you feed
// and its request ledger. Its chat is an ordinary pane in `transcripts` under the id `agent:<workspaceId>`, so
// `ChatView`, `messages` events and the self-check treat it like any agent.

extension APIClient {
    func workspaceAgent(_ workspaceId: String) async throws -> WorkspaceAgentContent {
        try await send(WorkspaceAgentContent.self, "GET", "workspaces/\(workspaceId)/agent")
    }

    /// The agent and one page of its chat (`APIClient.content(paneId:limit:before:)`).
    func workspaceAgent(_ workspaceId: String, limit: Int, before: String?) async throws -> WorkspaceAgentContent {
        try await send(WorkspaceAgentContent.self, "GET", "workspaces/\(workspaceId)/agent", query: Self.pageQuery(limit: limit, before: before))
    }

    /// The first message starts the agent; there is no separate start.
    func sendToWorkspaceAgent(_ workspaceId: String, text: String) async throws {
        try await raw("POST", "workspaces/\(workspaceId)/agent/messages", body: ["text": text], timeout: APIClient.slowTimeout)
    }

    func interruptWorkspaceAgent(_ workspaceId: String) async throws {
        try await raw("POST", "workspaces/\(workspaceId)/agent/interrupt")
    }

    /// 409 when the question was already answered (here or elsewhere).
    func answerWorkspaceAgent(_ workspaceId: String, approvalId: String, key: String) async throws {
        try await raw("POST", "workspaces/\(workspaceId)/agent/approval", body: ["approvalId": approvalId, "key": key])
    }

    func attention(_ workspaceId: String) async throws -> [AttentionItem] {
        try await send(DefaultEmpty<AttentionItem>.self, "GET", "workspaces/\(workspaceId)/attention").wrappedValue
    }

    func dismissAttention(id: String) async throws {
        try await raw("POST", "attention/dismiss", body: ["id": id])
    }

    /// Squash-merges the item's PR. `url` pins the PR the confirm showed (the server refuses any other). Returns the
    /// server's `output`.
    func mergeAttention(id: String, url: String?) async throws -> String {
        struct Out: Decodable { var output: String?; var error: String? }
        var body = ["id": id]
        if let url { body["url"] = url }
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

    func loadAgent(workspaceId: String) async {
        guard !demo else { return }
        do {
            let r = try await api.workspaceAgent(workspaceId, limit: Self.chatPageSize, before: nil)
            recordSkipped(type: "GET /workspaces/\(workspaceId)/agent")
            workspaceAgents[workspaceId] = r.agent
            let pane = r.paneId ?? AppStore.agentPane(workspaceId)
            if case .transcript(let sessionId, let messages)? = r.content {
                applyNewestPage(messages, sessionId: sessionId, page: r.page, into: pane)
            }
        } catch { report(error) }
    }

    /// Called by `send` for `agent:` panes: the pending bubble is already shown.
    func sendToAgent(workspaceId: String, text: String, pendingId: String) {
        let pane = AppStore.agentPane(workspaceId)
        var a = agentState(workspaceId)
        if a.status == .off || a.status == .idle { a.status = .starting }
        workspaceAgents[workspaceId] = a
        if demo {
            DemoData.reply(to: text, in: pane, store: self)
            return
        }
        Task {
            do { try await api.sendToWorkspaceAgent(workspaceId, text: text) } catch {
                pending[pane]?.removeAll { $0.id == pendingId }
                report(error)
            }
        }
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

    func attentionCount(_ workspaceId: String) -> Int { attentionItems(workspaceId).count }

    /// Replaces the list, keeping the item on top the same (by id) when it is still there.
    func setAttention(_ items: [AttentionItem], for workspaceId: String) {
        let ids = Set(items.map(\.id))
        dismissedAttention = dismissedAttention.filter { ids.contains($0) }
        // An answered/replied card: gone from the list → confirmed; still listed after 2 s → show it again.
        let now = Date()
        optimisticHidden = optimisticHidden.filter { id, at in ids.contains(id) && now.timeIntervalSince(at) < 2 }
        attention[workspaceId] = items
        // The feed re-reads its PRs every minute: the freshest status the chat's PR cards can get.
        for pr in items.compactMap(\.pr) {
            prStatus[pr.url] = pr
            prStatusAt[pr.url] = now
        }
        if let cur = attentionCurrent[workspaceId], !ids.contains(cur) {
            // The current one went away (answered, merged): keep the position, show what is now there.
            attentionCurrent[workspaceId] = nil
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
    }

    func currentAttentionIndex(_ workspaceId: String) -> Int {
        let items = attentionItems(workspaceId)
        guard let id = attentionCurrent[workspaceId], let i = items.firstIndex(where: { $0.id == id }) else { return 0 }
        return i
    }

    func pageAttention(_ workspaceId: String, by delta: Int) {
        let items = attentionItems(workspaceId)
        guard !items.isEmpty else { return }
        let i = (currentAttentionIndex(workspaceId) + delta + items.count) % items.count
        attentionCurrent[workspaceId] = items[i].id
    }

    func dismiss(_ item: AttentionItem) {
        // Show the next one in place.
        let items = attentionItems(item.workspaceId)
        if let i = items.firstIndex(of: item), items.count > 1 {
            attentionCurrent[item.workspaceId] = items[(i + 1) % items.count].id
        }
        dismissedAttention.insert(item.id)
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
        optimisticHidden[id] = Date()
    }

    func unhide(_ id: String) { optimisticHidden[id] = nil }

    /// Where a PR card reads its merge progress: the PR URL (shared by the Needs-you card and the chat card), else the item.
    static func mergeKey(_ item: AttentionItem) -> String { item.pr?.url ?? item.id }

    /// Squash-merges after the card's inline confirm (`MergeControl`). Progress and the result show on the card through
    /// `mergeProgress`; a merged Needs-you card stays up briefly with its ✓ before the list drops it.
    func merge(_ item: AttentionItem) {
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
            do {
                _ = try await api.mergeAttention(id: item.id, url: item.pr?.url)
                mergeProgress[key] = .merged
                try? await Task.sleep(for: .seconds(1.5))
                await loadAttention(workspaceId: item.workspaceId)
                if let url = item.pr?.url { await refreshPRs([url], force: true) }
            } catch APIClient.APIError.http(_, let body) {
                struct E: Decodable { var error: String? }
                mergeProgress[key] = .failed((try? JSONDecoder().decode(E.self, from: Data(body.utf8)))?.error ?? body)
            } catch {
                mergeProgress[key] = .failed(error.localizedDescription)
            }
        }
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
            let to = item.orchestratorId.flatMap(orchestrator).flatMap { $0.isWorkspaceAgent ? nil : $0.displayName } ?? "the Workspace agent"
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
        if let closed = closedSession(closedId) { openClosed(closed); return }
        selectedWorkspaceId = workspaceId
        showOverview = false
        voice = nil
        tabByWorkspace[workspaceId] = .closed(closedId)
    }

    /// "Fix checks" on a card whose PR's checks fail: the Session is asked to look into them (and the card waits for its
    /// next turn, `phase.ts` handed-off). Only with a live Session to ask.
    func canFixChecks(_ item: AttentionItem) -> Bool {
        item.blockedByChecks && item.orchestratorId.flatMap(orchestrator) != nil
    }

    func fixChecks(_ item: AttentionItem) {
        guard let o = item.orchestratorId.flatMap(orchestrator) else { return }
        send(item.fixChecksPrompt, to: o.leadPaneId, showIn: o.leadPaneId)
    }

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

// MARK: - Scheduled: reminders and routines (docs/API.md "Scheduled: reminders and routines")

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
}

extension AppStore {
    /// The Workspace's "Scheduled" section; nil (an older server) reads as empty.
    func scheduled(_ workspace: Workspace) -> ScheduledItems { workspace.scheduled ?? ScheduledItems() }

    /// Runs one Scheduled action; `label` is imperative ("Snooze Coinbase backfill for 1 hour"). The list refreshes from the next `state` event, so there is nothing to reload here.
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
