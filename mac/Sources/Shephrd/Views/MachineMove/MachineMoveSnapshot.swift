import AppKit
import SwiftUI

/// `--render-machine-move <dir>`: Settings → Move off screen in each state, from fixtures, then exits. No server.
@MainActor
enum MachineMoveSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        for (name, store) in states() { draw(name, store, to: out) }
        exit(0)
    }

    static func states() -> [(String, MachineMoveStore)] {
        typealias F = MachineMoveFixtures
        let connections = F.connections()
        func state(_ name: String, _ stage: MachineMoveStore.Stage, selection: MoveSelection = MoveSelection(), projects: [MoveProject] = [],
                   storage: MigrationStorage? = nil, error: String? = nil) -> (String, MachineMoveStore) {
            let store = MachineMoveStore(defaults: UserDefaults(suiteName: "dev.shephrd.machine-move-fixture") ?? .standard)
            store.show(stage: stage, connections: connections, source: ServerConnection.localId, destination: "core", selection: selection,
                       projects: projects, storage: storage ?? F.storage, error: error)
            return (name, store)
        }
        return [
            state("1-machines", .machines),
            state("2-same-machine", .machines, error: "This Mac and Core box are the same machine (studio.local). Pick another one."),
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
