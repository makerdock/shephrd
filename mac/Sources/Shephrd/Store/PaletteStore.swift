import Foundation

/// `AppStore` extension for the ⌘K palette (`Views/Sheets/CommandPalette.swift`): which Workspaces it lists and in
/// what order (`PaletteSearch.workspaces`), and the visit times that order uses.
extension AppStore {
    /// Every Workspace, archived ones included, ranked for `query` (most recently opened first when it is empty).
    func paletteWorkspaces(query: String) -> [Workspace] {
        let candidates = workspaces.map { ws in
            PaletteSearch.Candidate(id: ws.id, name: ws.displayName,
                                    visitedAt: workspaceVisitedAt[Self.archiveKey(ws)], archived: isArchived(ws))
        }
        let byId = Dictionary(workspaces.map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
        return PaletteSearch.workspaces(candidates, current: selectedWorkspace?.id, query: query).compactMap { byId[$0] }
    }

    /// Called whenever `selectedWorkspaceId` changes (the sidebar, ⌘K, ⌘-arrows, a jump to a Project or a link).
    func markVisited(_ workspaceId: String?) {
        guard let id = workspaceId, let ws = workspaces.first(where: { $0.id == id }) else { return }
        workspaceVisitedAt[Self.archiveKey(ws)] = Date().timeIntervalSince1970 * 1000
        prefs.set(workspaceVisitedAt, forKey: "workspaceVisitedAt")
    }
}
