import AppKit
import SwiftUI

/// `--render-side-chat-shell <dir> [--light]` (T7): the whole window (`RootView`, demo fixtures) with the side chat open,
/// in the three states that matter for the Supervisor link, each wide (1440 pt) and narrow (900 pt):
/// - `default-<w>.png`: nothing saved for the Workspace: what the panel mounts by default.
/// - `saved-<w>.png`: a Worker saved as the mount (a saved choice is kept).
/// - `supervisor-page-<w>.png`: the Overview's Supervisor page with the side chat preference on.
/// Same file on the base and the branch, so before and after are drawn by identical code.
@MainActor
extension FloatingShellSnapshot {
    static func renderSideChatShellAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let suite = "dev.shephrd.render.side-chat-shell"
        let defaults = UserDefaults(suiteName: suite) ?? .standard
        defaults.removePersistentDomain(forName: suite)
        let store = AppStore(demo: true, prefs: defaults)
        DemoData.load(into: store)
        store.connection = .demo
        SideChatSnapshot.loadWorkerChats(into: store)
        let layout = LayoutPrefs(defaults: defaults)
        layout.sideChatOpen = true
        layout.sidebarCollapsed = false
        var ok = true
        let widths: [(String, NSSize)] = [("wide", NSSize(width: 1440, height: 900)), ("narrow", NSSize(width: 900, height: 760))]
        for (w, size) in widths {
            store.showOverview = false
            store.select(tab: .workspaceAgent)
            ok = write(store: store, layout: layout, peek: false, size: size, to: out.appendingPathComponent("default-\(w).png")) && ok
            store.showOverview = true
            store.overviewTab = .supervisor
            ok = write(store: store, layout: layout, peek: false, size: size, to: out.appendingPathComponent("supervisor-page-\(w).png")) && ok
            store.showOverview = false
            store.setSideChatMount(paneId: SideChatSnapshot.workerPane, workspaceId: "wA")
            ok = write(store: store, layout: layout, peek: false, size: size, to: out.appendingPathComponent("saved-\(w).png")) && ok
            defaults.removePersistentDomain(forName: suite)
            store.sideChat.mounts = [:]
        }
        defaults.removePersistentDomain(forName: suite)
        exit(ok ? 0 : 1)
    }
}
