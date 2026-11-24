import Foundation

// The Overview page (the sidebar's first entry): "Needs you" across every Workspace, and one standup card per active
// agent (`GET /standups`, live through the SSE `standups` event). Its stored state is on `AppStore`
// (`showOverview`, `standups`, `loadingStandups`).

extension APIClient {
    /// `GET /standups`: one standup per active agent across every Workspace, each Workspace's built from its own facts.
    /// Can take a few seconds while cards are regenerated (the server waits up to ~8 s, then answers with what it has).
    func standups() async throws -> [Standup] {
        try await send(DefaultEmpty<Standup>.self, "GET", "standups", timeout: APIClient.slowTimeout).wrappedValue
    }
}

extension AppStore {
    func openOverview() {
        showOverview = true
        voice = nil
        Task { await loadStandups() }
    }

    /// Re-reads every Workspace's standups. Workspaces with no active agent come back empty and are cleared.
    func loadStandups() async {
        guard !demo, !loadingStandups else { return }
        loadingStandups = true
        defer { loadingStandups = false }
        do {
            let list = try await api.standups()
            recordSkipped(type: "GET /standups")
            var by: [String: [Standup]] = [:]
            for s in list { by[s.workspaceId, default: []].append(s) }
            standups = by
        } catch {
            // Keep the last cards; the page says nothing more than that they may be stale.
        }
    }

    /// Every card, waiting-on-you first, then the most recently active (the server's order within a Workspace).
    var allStandups: [Standup] {
        workspaces.flatMap { standups[$0.id] ?? [] }
            .sorted { a, b in
                if a.needsYou != b.needsYou { return a.needsYou }
                return a.lastActiveAt > b.lastActiveAt
            }
    }

    /// "Needs you" across every open Workspace, newest first.
    var overviewNeedsYou: [AttentionItem] {
        workspaces.flatMap { attentionItems($0.id) }.sorted { $0.at > $1.at }
    }

    /// A standup card's tap: its Session's tab, or the Workspace agent's tab.
    func openStandup(_ s: Standup) {
        if let o = s.orchestratorId, orchestrator(o) != nil {
            jump(to: o)
        } else if workspaces.contains(where: { $0.id == s.workspaceId }) {
            select(workspace: s.workspaceId)
            tabByWorkspace[s.workspaceId] = .workspaceAgent
        }
    }

    /// A "Needs you" row's tap: its Session's tab, else its Workspace agent's tab.
    func openOverviewItem(_ item: AttentionItem) {
        if let o = item.orchestratorId, orchestrator(o) != nil {
            jump(to: o)
        } else {
            select(workspace: item.workspaceId)
            tabByWorkspace[item.workspaceId] = .workspaceAgent
        }
    }
}
