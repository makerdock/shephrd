import Foundation

/// Opening a Session from the todo list: a live one's tab (its chat, the todo it came from highlighted in its Todos), or
/// a closed one's transcript, read-only with Reopen (`TabSelection.closed`, `ClosedSessionView`). A closed Session's chat
/// is pane `closed:<id>`, read through `GET /closed-sessions/:id/content` by the usual `loadContent` / `loadOlder`.
extension AppStore {
    nonisolated static func closedPane(_ closedId: String) -> String { "closed:\(closedId)" }

    nonisolated static func closedSessionId(ofPane paneId: String) -> String? {
        paneId.hasPrefix("closed:") ? String(paneId.dropFirst("closed:".count)) : nil
    }

    /// A live Session's tab, with `todoId` (a sub-todo or Worker row) highlighted in its Todos.
    func openSession(_ orchestratorId: String, todo todoId: String? = nil) {
        highlightedTodo[orchestratorId] = todoId
        jump(to: orchestratorId)
    }

    /// A closed Session: its transcript in place of a tab, with Reopen where the composer would be.
    func openClosed(_ closed: ClosedSession, todo todoId: String? = nil) {
        highlightedTodo[closed.orchestratorId] = todoId
        selectedWorkspaceId = closed.workspaceId
        showOverview = false
        voice = nil
        tabByWorkspace[closed.workspaceId] = .closed(closed.id)
        showSidebarTab(.workspaces)
    }

    func closedSession(_ id: String) -> ClosedSession? {
        workspaces.lazy.flatMap(\.closedSessions).first { $0.id == id }
    }

    /// Reopens it (a new tab, same folder, same conversation) and goes to that tab, which shows once `state` has it.
    /// `go`: go there even when its transcript isn't the tab on screen (the sidebar's "Closed & archived" Reopen).
    func reopen(_ closed: ClosedSession, go: Bool = false) async throws {
        let tabId = try await api.reopenClosed(id: closed.id)
        if let tabId { landReopened(closed, tabId: tabId, go: go) }
    }

    /// Where a reopen lands, once the server answered with the new tab's id: that tab, when its transcript is on screen
    /// or `go` asks for it; otherwise nothing moves.
    func landReopened(_ closed: ClosedSession, tabId: String, go: Bool) {
        guard go || tabByWorkspace[closed.workspaceId] == .closed(closed.id) else { return }
        // Only an explicit `go` moves the window: the transcript's own Reopen swaps its Workspace's tab in place, so
        // switching to another Workspace or the Overview while the request is in flight isn't undone when it answers.
        if go {
            selectedWorkspaceId = closed.workspaceId
            showOverview = false
            voice = nil
        }
        highlightedTodo[tabId] = highlightedTodo[closed.orchestratorId]
        tabByWorkspace[closed.workspaceId] = .project(tabId)
    }
}
