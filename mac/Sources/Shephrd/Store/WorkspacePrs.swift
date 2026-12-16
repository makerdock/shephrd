import AppKit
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

// MARK: - Row actions and refresh (docs/API.md "PR actions")

extension AppStore {
    /// One of a PR row's buttons. Open and Open on GitHub are the app's own; the rest go to the server, which checks the
    /// PR again before it acts (a stale button is a 409 with the reason, shown as a toast). Merge and Update branch pin the
    /// head the row showed, so a push after it was drawn refuses rather than merging what you didn't see.
    func runPrAction(_ id: PrCtaId, url: String, number: Int?, repo: String?, headSha: String?, workspaceId: String, orchestratorId: String?) async {
        switch id {
        case .open:
            showPR(url: url, workspaceId: workspaceId, orchestratorId: orchestratorId)
            return
        case .openGithub:
            if let u = URL(string: url) { NSWorkspace.shared.open(u) }
            return
        case .unknown:
            return
        default: break
        }
        guard let number, prActionsRunning[url] == nil else { return }
        guard !demo else { toast = "Not in the demo"; return }
        prActionsRunning[url] = id
        defer { prActionsRunning[url] = nil }
        do {
            let pin = id == .merge || id == .updateBranch ? headSha : nil
            let out = try await api.send(PrActionResult.self, "POST", "workspaces/\(workspaceId)/pull-requests/\(number)/actions",
                                         query: Self.repoQuery(repo), body: PrActionRequest(action: id, expectedHeadSha: pin), timeout: 120)
            toast = out.message
        } catch {
            toast = error.localizedDescription
        }
        await loadWorkspacePrs(workspaceId, force: true)
    }

    /// Pin or hide a PR's buttons (empty lists: back to the defaults). The row takes the server's buttons at once.
    func setPrCtaPrefs(_ prefs: PrCtaPrefs, url: String, number: Int?, repo: String?, workspaceId: String) async {
        guard let number else { return }
        guard !demo else { toast = "Not in the demo"; return }
        do {
            let out = try await api.send(PrCtaPrefsResult.self, "PUT", "workspaces/\(workspaceId)/pull-requests/\(number)/ctas",
                                         query: Self.repoQuery(repo), body: prefs)
            prCtaPrefs[url] = out.prefs
            if let i = workspacePrs[workspaceId]?.firstIndex(where: { $0.url == url }) { workspacePrs[workspaceId]?[i].ctas = out.ctas }
            if let i = workspaceRepoPrs[workspaceId]?.firstIndex(where: { $0.url == url }) { workspaceRepoPrs[workspaceId]?[i].ctas = out.ctas }
        } catch {
            toast = "Couldn't save that: \(error.localizedDescription)"
        }
    }

    /// The PRs header's refresh: the server reads GitHub again past its caches and runs the PR-ready pass, then answers
    /// with the list. One at a time per Workspace (a click while it runs does nothing; the button is disabled anyway).
    func refreshPrs(_ workspaceId: String) async {
        guard !prsRefreshing.contains(workspaceId) else { return }
        guard !demo else { toast = "Not in the demo"; return }
        prsRefreshing.insert(workspaceId)
        defer { prsRefreshing.remove(workspaceId) }
        do {
            let out = try await api.send(PrRefreshResult.self, "POST", "workspaces/\(workspaceId)/pull-requests/refresh", timeout: 180)
            workspacePrs[workspaceId] = out.prs.prs
            if let repo = out.prs.repoPrs { workspaceRepoPrs[workspaceId] = repo }
            workspacePrsLoadedAt[workspaceId] = Date()
        } catch {
            toast = "Couldn't refresh the PRs: \(error.localizedDescription)"
        }
    }

    private static func repoQuery(_ repo: String?) -> [URLQueryItem] {
        repo.map { [URLQueryItem(name: "repo", value: $0)] } ?? []
    }
}
