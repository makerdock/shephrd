import Foundation

/// What the sidebar's "Closed & archived" section (`ClosedSessionsSection`) lists, a pure function of the Workspace (tests: `ClosedSessionsSectionTests`).
enum ClosedArchived {
    /// Every closed Session (archived or not) and every archived live Project, newest first (by when it was archived,
    /// else closed). Live Sessions that aren't archived are left out: the tab strip and ⌘K have them.
    static func entries(in ws: Workspace, projects: [Orchestrator]) -> [ListEntry] {
        let archivedLive = projects.filter { !$0.isWorkspaceAgent && $0.archivedAt != nil }.map(ListEntry.live)
        let all = ws.closedSessions.map(ListEntry.closed) + archivedLive
        return all.sorted { recency($0) > recency($1) }
    }

    static func recency(_ e: ListEntry) -> Double {
        switch e {
        case .live(let o): return o.archivedAt ?? 0
        case .closed(let c): return c.archivedAt ?? c.closedAt
        }
    }
}
