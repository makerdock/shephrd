import AppKit
import SwiftUI

/// `--render-settings <dir>`: the whole Settings window (sidebar, title bar, page) off screen, fixed at its one size, from
/// fixtures (no server). Includes the worst cases: a Workspace with a very long name and an errored source, many
/// Workspaces, a failed host, and an Orchestrator page while it loads (placeholder rows, not a spinner).
@MainActor
enum SettingsShellSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        let registry = StoreRegistry(demo: true, connects: false)

        func draw<P: View>(_ name: String, _ tab: SettingsTab, _ page: P) {
            let root = SettingsShell(selection: .constant(tab)) { _ in page }
                .environment(store).environment(registry)
                .environment(\.renderingSnapshot, true).environment(\.colorScheme, SnapshotLook.scheme)
            let host = NSHostingView(rootView: root)
            host.appearance = SnapshotLook.appearance
            host.frame = NSRect(x: 0, y: 0, width: SettingsMetrics.sidebarWidth + SettingsMetrics.paneWidth, height: SettingsMetrics.windowHeight)
            let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = host
            defer { window.contentView = nil; window.close() }
            host.layoutSubtreeIfNeeded()
            guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
            host.cacheDisplay(in: host.bounds, to: rep)
            try? rep.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent("\(name).png"))
            print(name)
        }

        draw("1-general", .general, GeneralSettingsView(previewHarness: HarnessSettings(orchestrator: .devin, worker: .codex), previewWorkspaceChat: OrchestratorHarnessStatus(driver: .eve, harness: .eve, model: nil)))
        draw("2-supervisor", .supervisor, SupervisorSettingsView(initial: SupervisorSettings(mode: .readOnly, caps: SupervisorCaps(perTurn: 3, perWorkspacePerHour: 4, unansweredPerWorkspace: 1, turnsPerDay: 40), phoneWrites: false)))
        draw("3-prodwatch", .prodwatch, ProdWatchSettingsView(initial: ProdWatchFixtures.withAnomalies(), workspaces: ProdWatchSettingsSnapshot.workspaces))
        // Worst case: many Workspaces, one with a name that cannot fit on a line.
        let many: [(id: String, name: String)] = [("wA", "capacitr-app-with-an-extremely-long-workspace-name-that-keeps-going-and-going-until-it-has-to-wrap"),
                                                  ("wC", "levanto-sage"), ("wX", "a"), ("wY", "工作区 — ワークスペース")]
        draw("4-prodwatch-worst", .prodwatch, ProdWatchSettingsView(initial: ProdWatchFixtures.detectOnly(), workspaces: many))
        draw("5-orchestrator-loading", .orchestrator, OrchestratorSettingsView())
        draw("memory", .memory, MemorySettingsView(preview: MemoryListModel(page: MemoryFixtures.page(MemoryFilter()))))
        draw("memory-worst", .memory, MemorySettingsView(preview: MemoryListModel(page: MemoryFixtures.worst)))
        draw("memory-loading", .memory, MemorySettingsView(preview: MemoryListModel(page: nil, phase: .loading)))
        draw("memory-empty", .memory, MemorySettingsView(preview: MemoryListModel(page: nil), filter: MemoryFilter(kind: .plan, query: "nothing like this")))
        draw("memory-failed", .memory, MemorySettingsView(preview: MemoryListModel(page: nil, phase: .failed("The server took too long to answer. Try again."))))
        draw("memory-old-server", .memory, MemorySettingsView(preview: MemoryListModel(page: nil, phase: .unsupported)))
        if let host = try? JSONDecoder().decode(PublicHostStatus.self, from: Data(PublicHostSnapshot.fixtures[1].1.utf8)) {
            draw("6-artifact-host", .artifactHost, PublicHostSettingsView(initial: host))
        }
        if let failed = try? JSONDecoder().decode(PublicHostStatus.self, from: Data(PublicHostSnapshot.fixtures[2].1.utf8)) {
            draw("7-artifact-host-failed", .artifactHost, PublicHostSettingsView(initial: failed))
        }
        draw("8-updates", .updates, UpdatesSettingsView())
        exit(0)
    }
}
