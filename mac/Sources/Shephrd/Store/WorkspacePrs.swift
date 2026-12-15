import Foundation

/// The Pull requests list of a Workspace (`GET /workspaces/:id/pull-requests`): what its Sessions and their Workers raised,
/// open or merged, with state and merge-readiness, and (`repoPrs`) every other live PR of the repo from the same read. The server caches the GitHub reads (open ≤ 90 s, settled ≤ 10 min), so
/// reading it often is cheap; this keeps one list per Workspace and asks at most every 20 s unless forced.
extension AppStore {
    func loadWorkspacePrs(_ workspaceId: String, force: Bool = false) async {
        guard !demo else { return }
        if !force, let at = workspacePrsLoadedAt[workspaceId], Date().timeIntervalSince(at) < 20 { return }
        workspacePrsLoadedAt[workspaceId] = Date()
        do {
            let read = try await api.send(WorkspacePrs.self, "GET", "workspaces/\(workspaceId)/pull-requests")
            workspacePrs[workspaceId] = read.prs
            workspaceRepoPrs[workspaceId] = read.repoPrs ?? []
        } catch {
            workspacePrsLoadedAt[workspaceId] = nil
        }
    }
}
