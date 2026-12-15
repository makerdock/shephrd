import AppKit
import SwiftUI

/// `--render-takeover-fullbleed <dir>`: a taken-over Session's page in the whole window (`RootView` on the demo fixtures,
/// 1440×900): the terminal full width with the details column closed (1), the column floating over it (2), and a
/// narrower window with the column open (3). `--light` renders the light appearance. Then exits.
@MainActor
enum TakeoverFullBleedSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let suite = "dev.shephrd.render.takeover-fullbleed"
        let defaults = UserDefaults(suiteName: suite) ?? .standard
        defaults.removePersistentDomain(forName: suite)
        let store = AppStore(demo: true, prefs: defaults)
        DemoData.load(into: store)
        store.connection = .demo
        let layout = LayoutPrefs(defaults: defaults)
        store.select(tab: .project("wA:share"))
        // The view ends the take over when it leaves the screen (a render's window closing), so each shot sets it up again.
        func takeOver() {
            guard let o = store.selectedWorkspace?.orchestrators.first(where: { $0.id == "wA:share" }) else { return }
            store.takeovers[store.chatPane(for: o)] = TakeoverSession(preview: o.leadPaneId, lines: TakeoverSnapshot.claude, cols: 85,
                                                                       cursor: TakeoverSnapshot.cursor, controlling: true)
        }
        var ok = true
        func shot(_ name: String, open: Bool, size: NSSize? = nil) {
            layout.takeoverDetailOpen = open
            takeOver()
            ok = FloatingShellSnapshot.write(store: store, layout: layout, peek: false, appStorage: defaults, size: size,
                                             to: out.appendingPathComponent(name)) && ok
        }
        shot("1-terminal-full-width.png", open: false)
        shot("2-details-floating.png", open: true)
        shot("3-narrow-details-floating.png", open: true, size: NSSize(width: 1000, height: 700))
        defaults.removePersistentDomain(forName: suite)
        exit(ok ? 0 : 1)
    }
}
