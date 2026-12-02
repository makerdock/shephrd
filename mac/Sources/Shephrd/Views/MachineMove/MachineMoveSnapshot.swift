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

    /// The real `SettingsView` on its Move tab, tab strip included. A titled window would hand the tabs to its toolbar, which
    /// `cacheDisplay` can't draw (an empty band and a blank pill), so this hosts it borderless: SwiftUI then draws the strip itself.
    private static func drawSettings(to out: URL) {
        let registry = StoreRegistry(demo: true, connects: false)
        MachineMoveStore.shared.show(stage: .machines, connections: MachineMoveFixtures.connections(), source: ServerConnection.localId, destination: "core")
        AppUpdate.shared.settingsTab = .move
        let host = NSHostingView(rootView: SettingsView().environment(registry).environment(registry.store(for: ServerConnection.localId))
            .environment(\.renderingSnapshot, true).background(Theme.surface).preferredColorScheme(.dark))
        host.appearance = NSAppearance(named: .darkAqua)
        let window = NSWindow(contentRect: NSRect(x: -10_000, y: -10_000, width: 720, height: 600), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        RunLoop.main.run(until: Date().addingTimeInterval(0.6))
        let size = host.fittingSize
        host.frame = NSRect(x: 0, y: 0, width: max(720, size.width).rounded(.down), height: max(400, size.height).rounded(.down))
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        // The tab strip doesn't draw off screen (a blank white bar); keep the Settings content only, without the empty band below.
        guard let image = rep.cgImage, let cropped = image.cropping(to: contentRows(rep, width: image.width)) else { exit(1) }
        guard let png = NSBitmapImageRep(cgImage: cropped).representation(using: .png, properties: [:]),
              (try? png.write(to: out.appendingPathComponent("12-settings-window.png"))) != nil else { exit(1) }
        print("12-settings-window")
    }

    /// Rows below any near-white bar at the top, down to the last row that isn't plain background, plus a margin.
    private static func contentRows(_ rep: NSBitmapImageRep, width: Int) -> CGRect {
        let h = rep.pixelsHigh
        func row(_ y: Int) -> [NSColor] { stride(from: 8, to: width - 8, by: 8).compactMap { rep.colorAt(x: $0, y: y)?.usingColorSpace(.sRGB) } }
        func bright(_ y: Int) -> Bool { let r = row(y); return r.filter { $0.brightnessComponent > 0.9 }.count * 2 > r.count }
        var top = 0
        while top < h / 3, !bright(top) { top += 1 }
        if top < h / 3 { while top < h, bright(top) { top += 1 } } else { top = 0 }
        let ground = rep.colorAt(x: width / 2, y: h - 6)?.usingColorSpace(.sRGB)
        func plain(_ y: Int) -> Bool {
            guard let g = ground else { return false }
            return row(y).allSatisfy { abs($0.redComponent - g.redComponent) + abs($0.greenComponent - g.greenComponent) + abs($0.blueComponent - g.blueComponent) < 0.03 }
        }
        var bottom = h - 6
        while bottom > top, plain(bottom) { bottom -= 1 }
        let margin = 48
        top = min(h - 1, top + 8)
        bottom = min(h - 1, bottom + margin)
        return CGRect(x: 0, y: top, width: width, height: max(1, bottom - top))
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
