import Foundation

// The tab close button (× on a Session or Project tab, and ⌘W): an idle tab closes straight away; an active one opens
// `CloseTabSheet` with the facts at once and an AI summary of what's left when it arrives (≤ ~3 s, else facts only).
// Both paths close through `POST /sessions/:id/close`, the server's `close_session` path (recorded, reopenable from
// its item in the Projects todo list, worktree removed when clean), which also stops the agent and its live Workers.

extension APIClient {
    /// Facts only (`summary: false`) answers at once; with the summary the server waits on the model for ≤ 3 s.
    func closePreview(orchestratorId: String, summary: Bool) async throws -> ClosePreview {
        try await send(ClosePreview.self, "GET", "sessions/\(orchestratorId)/close-preview",
                       query: summary ? [URLQueryItem(name: "summary", value: "1")] : [], timeout: summary ? 6 : APIClient.timeout)
    }

    func closeSession(orchestratorId: String, discard: Bool, confirmed: Bool) async throws -> CloseSessionResult {
        try await send(CloseSessionResult.self, "POST", "sessions/\(orchestratorId)/close",
                       body: CloseSessionBody(discard: discard, confirmed: confirmed), timeout: APIClient.slowTimeout)
    }
}

private struct CloseSessionBody: Encodable { var discard: Bool; var confirmed: Bool }

/// The close sheet on screen: one tab, its preview, and what is in flight.
struct TabCloseRequest: Identifiable, Hashable {
    var id: String { orchestratorId }
    var orchestratorId: String
    var name: String
    var preview: ClosePreview
    /// The AI summary is still loading (spinner).
    var summaryLoading: Bool
    /// The close itself is in flight.
    var closing = false
    var error: String?
}

extension AppStore {
    /// How long the sheet shows the summary spinner before it settles for the facts alone.
    static let closeSummaryBudget: Duration = .milliseconds(3_200)

    /// The tab ⌘W closes: the selected Session or Project tab (never the pinned Workspace agent tab).
    var closableSelectedTab: String? {
        guard case .project(let id) = selectedTab, orchestrator(id) != nil else { return nil }
        return id
    }

    /// × or ⌘W on a tab. Idle → close now; active → the confirmation sheet.
    func requestClose(_ orchestratorId: String) {
        guard let o = orchestrator(orchestratorId), o.level != .workspace, tabClose == nil else { return }
        if demo { return demoRequestClose(o) }
        Task {
            do {
                let preview = try await api.closePreview(orchestratorId: o.id, summary: false)
                if !preview.active { return await performClose(o.id, name: o.displayName, discard: false, confirmed: false) }
                present(preview, name: o.displayName)
            } catch {
                toast = "Couldn't check \(o.displayName) before closing: \(error.localizedDescription)"
            }
        }
    }

    /// The sheet's Close (keep work) / Close & discard.
    func confirmClose(discard: Bool) {
        guard var req = tabClose, !req.closing else { return }
        req.closing = true
        req.error = nil
        tabClose = req
        if demo { return demoClose(req.orchestratorId, name: req.name, discard: discard) }
        Task { await performClose(req.orchestratorId, name: req.name, discard: discard, confirmed: true) }
    }

    func cancelClose() { tabClose = nil }

    /// Opens the sheet with the facts, then asks for the summary; the facts never wait on it.
    private func present(_ preview: ClosePreview, name: String) {
        let id = preview.orchestratorId
        tabClose = TabCloseRequest(orchestratorId: id, name: name, preview: preview, summaryLoading: true)
        let fetch = Task { try await api.closePreview(orchestratorId: id, summary: true) }
        Task {
            // Whichever comes first: the summary, or the budget running out (facts only).
            let timer = Task { try? await Task.sleep(for: Self.closeSummaryBudget); fetch.cancel() }
            let result = try? await fetch.value
            timer.cancel()
            guard var req = tabClose, req.orchestratorId == id, req.summaryLoading else { return }
            req.summaryLoading = false
            if let result, result.summaryStatus == .ready, let summary = result.summary {
                req.preview.summary = summary
                req.preview.summaryStatus = .ready
            } else {
                req.preview.summaryStatus = result?.summaryStatus == .failed ? .failed : .timeout
            }
            tabClose = req
        }
    }

    private func performClose(_ id: String, name: String, discard: Bool, confirmed: Bool) async {
        do {
            let out = try await api.closeSession(orchestratorId: id, discard: discard, confirmed: confirmed)
            if out.closed {
                tabClose = nil
                closed(id, name: name, stoppedWorkers: out.stoppedWorkers)
                await loadState()
            } else if let preview = out.preview {
                // It became active since the preview: confirm after all.
                present(preview, name: name)
            } else if tabClose != nil {
                tabClose?.closing = false
                tabClose?.error = out.reason ?? "It wasn't closed."
            } else {
                toast = out.reason ?? "\(name) wasn't closed."
            }
        } catch {
            if tabClose != nil {
                tabClose?.closing = false
                tabClose?.error = error.localizedDescription
            } else {
                toast = "Couldn't close \(name): \(error.localizedDescription)"
            }
        }
    }

    /// After a close: move off the closed tab (to its left neighbour, else the Workspace agent) and say so.
    private func closed(_ id: String, name: String, stoppedWorkers: Int) {
        if let ws = workspace(of: id), tabByWorkspace[ws.id] == .project(id) {
            let ids = projects(in: ws).map(\.id)
            let i = ids.firstIndex(of: id) ?? 0
            let next = ids.indices.contains(i - 1) ? ids[i - 1] : ids.indices.contains(i + 1) ? ids[i + 1] : nil
            tabByWorkspace[ws.id] = next.map { .project($0) } ?? .workspaceAgent
        }
        let workers = stoppedWorkers > 0 ? " and stopped \(Fmt.plural(stoppedWorkers, "Worker"))" : ""
        toast = "Closed \(name)\(workers). Reopen it from Closed & archived in the sidebar."
    }

    // MARK: Demo

    /// Demo parity: a preview from the fixture's own state, a canned summary after a moment.
    private func demoRequestClose(_ o: Orchestrator) {
        let working = o.agents.first?.status == .working
        let workers = o.spawned.filter { $0.status == .working || $0.status == .blocked }.count
        let running = o.plan.map { $0.status == .running || $0.status == .planning } ?? false
        let dirty = o.session != nil && working
        var reasons: [String] = []
        if working { reasons.append("working right now") }
        if o.needsYou { reasons.append("waiting on your answer") }
        if workers > 0 { reasons.append(workers == 1 ? "a Worker is still running" : "\(workers) Workers are still running") }
        else if running, let p = o.plan { reasons.append("its plan is \(p.status.rawValue) (\(p.doneCount)/\(p.totalCount) merged)") }
        if dirty { reasons += ["3 uncommitted files", "2 unpushed commits"] }
        let preview = ClosePreview(
            orchestratorId: o.id, active: !reasons.isEmpty, reasons: reasons,
            facts: ClosePreviewFacts(branch: o.session?.branch ?? "main", uncommitted: dirty ? 3 : 0, unpushed: dirty ? 2 : 0, workers: workers,
                                     plan: running ? o.plan.map { "\($0.title): \($0.status.rawValue), \($0.doneCount)/\($0.totalCount) merged" } : nil,
                                     working: working, waiting: o.needsYou, gitRead: o.session != nil),
            lossy: dirty, summary: nil, summaryStatus: .skipped, checkedAt: Date().timeIntervalSince1970 * 1000)
        guard preview.active else { return demoClose(o.id, name: o.displayName, discard: false) }
        tabClose = TabCloseRequest(orchestratorId: o.id, name: o.displayName, preview: preview, summaryLoading: true)
        Task {
            try? await Task.sleep(for: .milliseconds(1_200))
            guard var req = tabClose, req.orchestratorId == o.id else { return }
            req.summaryLoading = false
            req.preview.summary = Self.demoSummary(o)
            req.preview.summaryStatus = .ready
            tabClose = req
        }
    }

    static func demoSummary(_ o: Orchestrator) -> String {
        [
            "It was wiring \(o.plan?.title ?? o.displayName) end to end and is mid-way through the server half.",
            "Unfinished: the migration for old rows and the tests for the new route.",
            "Closing now drops the uncommitted edits to the share sheet; the commits stay on its branch.",
        ].joined(separator: "\n")
    }

    private func demoClose(_ id: String, name: String, discard: Bool) {
        let stopped = orchestrator(id)?.spawned.count ?? 0
        closed(id, name: name, stoppedWorkers: stopped)
        if var s = state {
            for i in s.workspaces.indices { s.workspaces[i].orchestrators.removeAll { $0.id == id } }
            state = s
        }
        tabClose = nil
    }
}
