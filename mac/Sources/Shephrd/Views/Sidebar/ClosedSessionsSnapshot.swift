import AppKit
import SwiftUI

/// `--render-closed-sessions <dir>`: the sidebar's "Closed & archived" section (`ClosedSessionsSection`) in the whole
/// window (`RootView`) on the demo fixtures, drawn off screen the way `FloatingShellSnapshot` draws it, then exits.
/// No server; prefs (layout and `@AppStorage`) live in a scratch `UserDefaults` suite.
/// - `1-collapsed.png`: the Workspace agent tab, the section collapsed (the default) at the sidebar's bottom.
/// - `2-expanded.png`: expanded: the three closed Sessions, newest first, with Reopen or Restore.
/// - `3-transcript.png`: a closed row clicked: its read-only transcript, with Reopen where the composer would be.
/// - `4-reopened.png`: Reopen pressed: the server's answer (the new tab id, then a `state` without the closed one and
///   with the new tab) is applied as it would arrive, and the window lands on the reopened Session's tab.
@MainActor
enum ClosedSessionsSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let suite = "dev.shephrd.render.closed-sessions"
        let defaults = UserDefaults(suiteName: suite) ?? .standard
        defaults.removePersistentDomain(forName: suite)
        let store = AppStore(demo: true, prefs: defaults)
        DemoData.load(into: store)
        store.connection = .demo
        let layout = LayoutPrefs(defaults: defaults)
        layout.needsYouCollapsed = true

        var ok = true
        func shot(_ name: String) {
            ok = FloatingShellSnapshot.write(store: store, layout: layout, peek: false, appStorage: defaults,
                                             to: out.appendingPathComponent(name)) && ok
        }
        store.select(tab: .workspaceAgent)
        shot("1-collapsed.png")
        defaults.set(true, forKey: "closedSessionsExpanded")
        shot("2-expanded.png")

        guard let closed = store.closedSession("cs_wallet") else { exit(1) }
        store.openClosed(closed)
        shot("3-transcript.png")

        // What `POST /closed-sessions/:id/reopen` and the `state` after it hand the app: the closed item is gone and a
        // live tab with the same name, folder and branch takes its place.
        let tabId = "wA:wallet-reopened"
        if var state = store.state, let wi = state.workspaces.firstIndex(where: { $0.id == closed.workspaceId }),
           var tab = state.workspaces[wi].orchestrators.first(where: { $0.id == "wA:levanto" }) {
            tab.id = tabId
            tab.name = closed.name
            tab.leadPaneId = "\(tabId).lead"
            tab.status = .idle
            tab.completedAt = nil
            tab.archivedAt = nil
            tab.plan = closed.plan
            tab.progress = closed.progress
            tab.session?.branch = closed.branch
            state.workspaces[wi].orchestrators.append(tab)
            state.workspaces[wi].closedSessions.removeAll { $0.id == closed.id }
            store.state = state
        }
        store.landReopened(closed, tabId: tabId, go: true)
        shot("4-reopened.png")
        defaults.removePersistentDomain(forName: suite)
        exit(ok ? 0 : 1)
    }
}
