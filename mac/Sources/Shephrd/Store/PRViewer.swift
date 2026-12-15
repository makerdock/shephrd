import AppKit
import Foundation

/// The one way the app opens a pull request: every PR row and chip (the Session history's chips, the Pull requests
/// section's Session and repo rows) calls `showPR`. For now it opens the PR on GitHub; the in-app PR viewer replaces the
/// body, so no caller changes.
extension AppStore {
    /// Open the PR at `url`. `workspaceId` is the Workspace whose list it came from, `orchestratorId` the Session that
    /// raised it, when known (the viewer sends what you write there to that Session).
    func showPR(url: String, workspaceId: String?, orchestratorId: String?) {
        guard let u = URL(string: url), u.scheme == "https" || u.scheme == "http" else {
            toast = "No link for that PR"
            return
        }
        NSWorkspace.shared.open(u)
    }
}
