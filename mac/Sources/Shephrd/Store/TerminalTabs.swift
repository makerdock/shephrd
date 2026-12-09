import Foundation

/// Terminal tabs: a Workspace's tab strip can hold shells on the server's machine next to its Projects and Sessions.
/// The shells live on the server (`/api/terminals`, tagged with the Workspace); this keeps one `TerminalSession` per tab.
/// `terminalOrder[workspaceId]` is the tab order, `terminalSessions` the sessions by tab id (a local id for a tab opened
/// here, the shell's own id for one found on the server).
extension AppStore {
    func terminalTitle(_ tabId: String, in workspaceId: String) -> String {
        let i = (terminalOrder[workspaceId] ?? []).firstIndex(of: tabId) ?? 0
        return i == 0 ? "Terminal" : "Terminal \(i + 1)"
    }

    /// + → Terminal (⌥⌘T): a new shell in the Workspace's root, as a new tab, selected.
    func openTerminal(in ws: Workspace) {
        let tabId = "term-" + UUID().uuidString.prefix(8).lowercased()
        // Demo: a fixture session with no transport, so the tab's page never reaches a server.
        let session = demo ? TerminalSession(cwd: ws.root ?? "", home: "", output: "") : makeTerminalSession(workspaceId: ws.id)
        terminalSessions[tabId] = session
        terminalOrder[ws.id, default: []].append(tabId)
        select(tab: .terminal(tabId))
        guard !demo else { return }
        Task { await session.open(startNew: true) }
    }

    /// Brings back the tabs of shells the server still has for this Workspace (after a restart of the app, or a server
    /// switch): each reconnects and replays its scrollback.
    func loadTerminals(in ws: Workspace) async {
        guard !demo else { return }
        let generation = serverGeneration
        guard let shells = try? await APITerminalTransport(api: api).list(workspaceId: ws.id), generation == serverGeneration else { return }
        let known = Set(terminalSessions.values.compactMap(\.shellId))
        for shell in shells.sorted(by: { $0.createdAt < $1.createdAt }) where !known.contains(shell.id) && !terminalPending.contains(shell.id) {
            let session = makeTerminalSession(workspaceId: ws.id)
            terminalSessions[shell.id] = session
            terminalOrder[ws.id, default: []].append(shell.id)
            Task { await session.open(attaching: shell) }
        }
    }

    /// × or ⌘W on a Terminal tab: ends its shell (and anything it started) on the server.
    func closeTerminal(_ tabId: String) {
        guard let session = terminalSessions.removeValue(forKey: tabId) else { return }
        for ws in terminalOrder.keys { terminalOrder[ws]?.removeAll { $0 == tabId } }
        let shellId = session.shellId
        if let shellId { terminalPending.insert(shellId) }
        if let ws = workspaces.first(where: { tabByWorkspace[$0.id] == .terminal(tabId) }) {
            let rest = terminalOrder[ws.id] ?? []
            tabByWorkspace[ws.id] = rest.last.map { .terminal($0) } ?? .workspaceAgent
        }
        Task {
            await session.end()
            if let shellId { terminalPending.remove(shellId) }
        }
    }

    func resetTerminals() {
        for s in terminalSessions.values { s.stop() }
        terminalSessions = [:]
        terminalOrder = [:]
    }

    private func makeTerminalSession(workspaceId: String) -> TerminalSession {
        TerminalSession(transport: APITerminalTransport(api: api), workspaceId: workspaceId)
    }
}
