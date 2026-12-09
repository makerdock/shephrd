import AppKit
import SwiftUI

/// `--render-machine-move <dir>`: Settings → Move off screen in each state, from fixtures, then exits. No server.
@MainActor
enum MachineMoveSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        // Nothing here may reach a server: reads are aimed at a closed port, writes are dropped.
        setenv("SHEPHRD_URL", "http://127.0.0.1:9/api", 1)
        APIClient.readOnly = true
        let all = states()
        for (name, store) in all { draw(name, store, to: out) }
        drawSettings(to: out)
        exit(0)
    }

    static func states() -> [(String, MachineMoveStore)] {
        typealias F = MachineMoveFixtures
        let connections = F.connections()
        func state(_ name: String, _ stage: MachineMoveStore.Stage, selection: MoveSelection = MoveSelection(), projects: [MoveProject] = [],
                   storage: MigrationStorage? = nil, error: String? = nil, same: Bool = false) -> (String, MachineMoveStore) {
            let store = MachineMoveStore(defaults: UserDefaults(suiteName: "dev.shephrd.machine-move-fixture") ?? .standard)
            store.show(stage: stage, connections: connections, source: ServerConnection.localId, destination: "core", selection: selection,
                       projects: projects, storage: storage ?? F.storage, error: error, sameMachine: same ? [ServerConnection.localId, "core"] : nil)
            return (name, store)
        }
        return [
            state("1-machines", .machines),
            state("2-same-machine", .machines, error: "This Mac and Core box are the same machine (studio.local). Pick another one.", same: true),
            state("3-select", .select, selection: F.selection(select: ["w1", "w2", "w3"])),
            state("4-select-search", .select, selection: F.selection(search: "storefront", select: ["w1", "w3"])),
            state("5-select-archived", .select, selection: F.selection(filter: .archived, select: ["w6"])),
            state("6-review", .review, projects: F.review()),
            state("7-review-fits", .review, projects: Array(F.review().prefix(2))),
            state("8-review-disk-short", .review, projects: Array(F.review(short: true).prefix(2)), storage: F.tightStorage),
            state("9-progress", .progress, projects: F.progress(), storage: F.tightStorage),
            state("10-progress-more", .progress, projects: F.moreProgress()),
            state("11-done", .progress, projects: F.done()),
        ]
    }

    /// The real `SettingsView` on its Move page, sidebar and title bar included, at the window's one fixed size
    /// (`SettingsMetrics`). The shell draws its own sidebar (no toolbar tabs for `cacheDisplay` to miss), so the whole
    /// window is kept, hosted borderless. Off screen the page has no ScrollView, so Move content taller than the pane is cut
    /// at the pane's bottom edge, where the real window scrolls.
    private static func drawSettings(to out: URL) {
        let registry = StoreRegistry(demo: true, connects: false)
        MachineMoveStore.shared.show(stage: .machines, connections: MachineMoveFixtures.connections(), source: ServerConnection.localId, destination: "core")
        AppUpdate.shared.settingsTab = .move
        let host = NSHostingView(rootView: SettingsView().environment(registry).environment(registry.store(for: ServerConnection.localId))
            .environment(\.renderingSnapshot, true).background(Theme.surface).preferredColorScheme(.dark))
        host.appearance = NSAppearance(named: .darkAqua)
        let size = NSSize(width: SettingsMetrics.sidebarWidth + SettingsMetrics.paneWidth, height: SettingsMetrics.windowHeight)
        let window = NSWindow(contentRect: NSRect(x: -10_000, y: -10_000, width: size.width, height: size.height), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.frame = NSRect(origin: .zero, size: size)
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.6))
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]),
              (try? png.write(to: out.appendingPathComponent("12-settings-window.png"))) != nil else { exit(1) }
        print("12-settings-window")
    }

    private static func draw(_ name: String, _ store: MachineMoveStore, to out: URL) {
        let host = NSHostingView(rootView: MachineMoveView(store: store).environment(StoreRegistry(demo: true, connects: false)).environment(\.renderingSnapshot, true)
            .background(Theme.surface).environment(\.colorScheme, .dark))
        host.appearance = NSAppearance(named: .darkAqua)
        host.frame = NSRect(x: 0, y: 0, width: host.fittingSize.width.rounded(.down), height: host.fittingSize.height.rounded(.down))
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]), (try? png.write(to: out.appendingPathComponent("\(name).png"))) != nil else { exit(1) }
        print(name)
    }
}
