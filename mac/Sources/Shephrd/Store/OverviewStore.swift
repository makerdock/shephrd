import Foundation

// The Overview page (the sidebar's first entry): "Needs you" across every Workspace, and one standup card per project
// (Workspace folder; `GET /standups`, live through the SSE `standups` event). Its stored state is on `AppStore`
// (`showOverview`, `standups`, `loadingStandups`).

extension APIClient {
    /// `GET /standups`: one standup per Workspace (folder) with live agents or recent work, built from its own facts.
    /// Can take a few seconds while cards are regenerated (the server waits up to ~8 s, then answers with what it has).
    func standups() async throws -> [Standup] {
        try await send(DefaultEmpty<Standup>.self, "GET", "standups", timeout: APIClient.slowTimeout).wrappedValue
    }

    /// `GET /standups?workspaceId=`: that one Workspace's standup (empty when it has nothing to report).
    func standups(workspaceId: String) async throws -> [Standup] {
        try await send(DefaultEmpty<Standup>.self, "GET", "standups", query: [URLQueryItem(name: "workspaceId", value: workspaceId)],
                       timeout: APIClient.slowTimeout).wrappedValue
    }
}

extension AppStore {
    /// The Machines page in the main area (sidebar entry, ⌘⇧M). `showOverview = false` leaves an idea page and the
    /// Overview first; `showMachines` is set after it, since that assignment clears it.
    func openMachines() {
        showOverview = false
        voice = nil
        showMachines = true
    }

    func openOverview() {
        showOverview = true
        overviewTab = .overview
        voice = nil
        Task { await loadStandups() }
        Task { await loadSupervisor() }
    }

    /// Re-reads every Workspace's standup. Workspaces with nothing to report come back without one and are cleared.
    func loadStandups() async {
        guard !demo, !loadingStandups else { return }
        loadingStandups = true
        defer { loadingStandups = false }
        do {
            let list = try await api.standups()
            recordSkipped(type: "GET /standups")
            standups = Dictionary(list.map { ($0.workspaceId, $0) }, uniquingKeysWith: { a, _ in a })
        } catch {
            // Keep the last cards; the page says nothing more than that they may be stale.
        }
    }

    /// Re-reads one Workspace's standup (the Standup quick action's open and its Refresh). Nothing to report clears it.
    func loadStandup(workspaceId: String) async {
        guard !demo, !loadingStandupFor.contains(workspaceId) else { return }
        loadingStandupFor.insert(workspaceId)
        defer { loadingStandupFor.remove(workspaceId) }
        do {
            let list = try await api.standups(workspaceId: workspaceId)
            recordSkipped(type: "GET /standups?workspaceId=")
            standups[workspaceId] = list.first
        } catch {
            // Keep the last card; the popover shows when it was written.
        }
    }

    /// The Standup quick action from anywhere (the header button, the sidebar row's context menu): that Workspace's agent tab, with its
    /// Standup popover open under the header button.
    func openStandup(_ workspaceId: String) {
        guard workspaces.contains(where: { $0.id == workspaceId }) else { return }
        openWorkspaceAgentTab(workspaceId)
        standupFor = workspaceId
    }

    /// Every project's card, waiting-on-you first, then the most recently active.
    var allStandups: [Standup] {
        workspaces.compactMap { standups[$0.id] }
            .sorted { a, b in
                if a.needsYou != b.needsYou { return a.needsYou }
                return a.lastActiveAt > b.lastActiveAt
            }
    }

    /// "Needs you" across every open Workspace, the idea cards (#90) and the load guard's system cards, newest first.
    var overviewNeedsYou: [AttentionItem] {
        (workspaces.flatMap { attentionItems($0.id) } + ideaCards + systemCards).sorted { $0.at > $1.at }
    }

    /// The Overview's "Needs you": each Workspace with something waiting, the one with the newest item first.
    var overviewNeedsYouGroups: [OverviewNeedsYouGroup] {
        workspaces.compactMap { ws -> OverviewNeedsYouGroup? in
            let items = attentionItems(ws.id)
            guard let newest = items.map(\.at).max() else { return nil }
            return OverviewNeedsYouGroup(workspace: ws, count: items.count, newest: newest)
        }
        .sorted { $0.newest > $1.newest }
    }

    /// A Workspace's agent tab (the Overview's project headers and standup cards, and a reply started from its Needs-you card).
    func openWorkspaceAgentTab(_ workspaceId: String) {
        guard workspaces.contains(where: { $0.id == workspaceId }) else { return }
        select(workspace: workspaceId)
        tabByWorkspace[workspaceId] = .workspaceAgent
    }

    /// A "Needs you" row's tap: an idea card's idea, its Session's tab, else its Workspace agent's tab.
    func openOverviewItem(_ item: AttentionItem) {
        if item.isIdeaCard {
            openIdeaCard(item)
        } else if let o = item.orchestratorId, orchestrator(o) != nil {
            jump(to: o)
        } else if let closedId = item.closedId {
            openClosedCard(closedId, workspaceId: item.workspaceId)
        } else {
            select(workspace: item.workspaceId)
            tabByWorkspace[item.workspaceId] = .workspaceAgent
        }
    }
}

/// One Workspace in the Overview's "Needs you": its card is `NeedsYouView(workspace:)`, as in the right panel.
struct OverviewNeedsYouGroup: Identifiable {
    var workspace: Workspace
    var count: Int
    var newest: Double
    var id: String { workspace.id }
}
