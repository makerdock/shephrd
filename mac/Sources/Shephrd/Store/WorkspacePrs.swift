import Foundation

/// The Pull requests list of a Workspace (`GET /workspaces/:id/pull-requests`): what its Sessions and their Workers raised,
/// open or merged, with state and merge-readiness, and (`repoPrs`) the rest of the repo from the same read: other open PRs,
/// then the ones merged or closed in the last 14 days. The server caches the GitHub reads (open ≤ 90 s, settled ≤ 10 min),
/// so reading it often is cheap; this keeps one list per Workspace and asks at most every 20 s unless forced. The server
/// never holds the list for a cold repo read: while `repoPrsPending`, this asks again after 5 s (three times at most).
extension AppStore {
    func loadWorkspacePrs(_ workspaceId: String, force: Bool = false) async {
        guard !demo else { return }
        if !force, let at = workspacePrsLoadedAt[workspaceId], Date().timeIntervalSince(at) < 20 { return }
        workspacePrsLoadedAt[workspaceId] = Date()
        do {
            let read = try await api.send(WorkspacePrs.self, "GET", "workspaces/\(workspaceId)/pull-requests")
            workspacePrs[workspaceId] = read.prs
            // An older server sends no repo rows: keep what an earlier read had rather than dropping them.
            if let repo = read.repoPrs { workspaceRepoPrs[workspaceId] = repo }
            let tries = workspaceRepoPrsRetries[workspaceId, default: 0]
            if read.repoPrsPending == true, tries < 3 {
                workspaceRepoPrsRetries[workspaceId] = tries + 1
                Task { [weak self] in
                    try? await Task.sleep(for: .seconds(5))
                    await self?.loadWorkspacePrs(workspaceId, force: true)
                }
            } else if read.repoPrsPending != true {
                workspaceRepoPrsRetries[workspaceId] = 0
            }
        } catch {
            workspacePrsLoadedAt[workspaceId] = nil
        }
    }
}
