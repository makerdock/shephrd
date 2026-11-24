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
    }

    func closedSession(_ id: String) -> ClosedSession? {
        workspaces.lazy.flatMap(\.closedSessions).first { $0.id == id }
    }

    /// Reopens it (a new tab, same folder, same conversation) and goes to that tab, which shows once `state` has it.
    func reopen(_ closed: ClosedSession) async throws {
        let tabId = try await api.reopenClosed(id: closed.id)
        if let tabId, tabByWorkspace[closed.workspaceId] == .closed(closed.id) {
            highlightedTodo[tabId] = highlightedTodo[closed.orchestratorId]
            tabByWorkspace[closed.workspaceId] = .project(tabId)
        }
    }
}
