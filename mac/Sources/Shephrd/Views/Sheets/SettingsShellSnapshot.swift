import AppKit
import SwiftUI

/// `--render-settings <dir>`: the whole Settings window (sidebar, title bar, page) off screen, fixed at its one size, from
/// fixtures (no server). Includes the worst cases: a Workspace with a very long name and an errored source, many
/// Workspaces, a failed host, and General's Agents section with the Workspace agent model block.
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

        /// One page alone at a height that shows all of it (General is longer than the window, which scrolls it).
        func drawTall<P: View>(_ name: String, height: CGFloat = 1500, _ page: P) {
            let root = page.environment(\.settingsTitle, "General").frame(width: SettingsMetrics.paneWidth, height: height, alignment: .top)
                .background(Theme.sheet)
                .environment(store).environment(registry)
                .environment(\.renderingSnapshot, true).environment(\.colorScheme, SnapshotLook.scheme)
            let host = NSHostingView(rootView: root)
            host.appearance = SnapshotLook.appearance
            host.frame = NSRect(x: 0, y: 0, width: SettingsMetrics.paneWidth, height: height)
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

        draw("1-general", .general, GeneralSettingsView(previewHarness: HarnessSettings(orchestrator: .devin, worker: .codex), previewWorkspaceChat: OrchestratorHarnessStatus(driver: .eve, harness: .eve, model: nil, defaultModel: "subq-savant-1.4"), previewEndpoint: OrchestratorModelStatus(baseUrl: nil, model: nil, tokenSource: nil, envOverrides: nil)))
        // The stored setting is Claude on the SDK, the case the stale "eve" label hid: the model block with the harness's own list.
        let claude = OrchestratorHarnessStatus(driver: .sdk, harness: .claude, model: "opus")
        let claudeModels = [OrchestratorModelOption(id: "default", name: "Default (recommended)"), OrchestratorModelOption(id: "sonnet", name: "Sonnet"), OrchestratorModelOption(id: "opus", name: "Opus")]
        draw("1b-general-claude", .general, GeneralSettingsView(previewHarness: HarnessSettings(orchestrator: .claude, worker: .codex), previewWorkspaceChat: claude, previewEndpoint: OrchestratorModelStatus(baseUrl: nil, model: nil, tokenSource: nil, envOverrides: nil), previewModels: claudeModels))
        draw("1c-general-claude-unset", .general, GeneralSettingsView(previewHarness: HarnessSettings(orchestrator: .claude, worker: .codex), previewWorkspaceChat: OrchestratorHarnessStatus(driver: .sdk, harness: .claude, model: nil), previewEndpoint: OrchestratorModelStatus(baseUrl: nil, model: nil, tokenSource: nil, envOverrides: nil)))
        drawTall("tall-claude", GeneralSettingsView(previewHarness: HarnessSettings(orchestrator: .claude, worker: .codex), previewWorkspaceChat: claude, previewEndpoint: OrchestratorModelStatus(baseUrl: nil, model: nil, tokenSource: nil, envOverrides: nil), previewModels: claudeModels))
        drawTall("tall-eve", GeneralSettingsView(previewHarness: HarnessSettings(orchestrator: .devin, worker: .codex), previewWorkspaceChat: OrchestratorHarnessStatus(driver: .eve, harness: .eve, model: nil, defaultModel: "subq-savant-1.4"), previewEndpoint: OrchestratorModelStatus(baseUrl: nil, model: nil, tokenSource: nil, envOverrides: nil)))
        drawTall("tall-claude-endpoint", GeneralSettingsView(previewHarness: HarnessSettings(orchestrator: .claude, worker: .claude), previewWorkspaceChat: OrchestratorHarnessStatus(driver: .sdk, harness: .claude, model: nil), previewEndpoint: OrchestratorModelStatus(baseUrl: "https://api.z.ai/api/anthropic", model: "GLM-5.3", tokenSource: "file", envOverrides: nil)))
        draw("1d-general-codex", .general, GeneralSettingsView(previewHarness: HarnessSettings(orchestrator: .codex, worker: .codex), previewWorkspaceChat: OrchestratorHarnessStatus(driver: .acpx, harness: .codex, model: nil), previewEndpoint: OrchestratorModelStatus(baseUrl: nil, model: nil, tokenSource: nil, envOverrides: nil)))
        draw("2-supervisor", .supervisor, SupervisorSettingsView(initial: SupervisorSettings(mode: .readOnly, caps: SupervisorCaps(perTurn: 3, perWorkspacePerHour: 4, unansweredPerWorkspace: 1, turnsPerDay: 40), phoneWrites: false)))
        draw("3-prodwatch", .prodwatch, ProdWatchSettingsView(initial: ProdWatchFixtures.withAnomalies(), workspaces: ProdWatchSettingsSnapshot.workspaces))
        // Worst case: many Workspaces, one with a name that cannot fit on a line.
        let many: [(id: String, name: String)] = [("wA", "capacitr-app-with-an-extremely-long-workspace-name-that-keeps-going-and-going-until-it-has-to-wrap"),
                                                  ("wC", "levanto-sage"), ("wX", "a"), ("wY", "工作区 — ワークスペース")]
        draw("4-prodwatch-worst", .prodwatch, ProdWatchSettingsView(initial: ProdWatchFixtures.detectOnly(), workspaces: many))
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
        // Automations: the list, a detail, and the worst case (200 runs, a very long prompt, a failed run with an error), and none at all.
        let demoWorkspaces = store.workspaces
        draw("9-automations", .automations, AutomationsSettingsView())
        draw("10-automations-detail", .automations,
             AutomationsSettingsView(openId: "reminder:rm-health0a", previewRuns: SchedulerLogModel(runs: SchedulerLogFixtures.normal)))
        if let base = demoWorkspaces.first {
            let worst = AutomationsSnapshot.worstWorkspace(base)
            draw("11-automations-worst", .automations,
                 AutomationsSettingsView(openId: "reminder:rm-worst", previewRuns: SchedulerLogModel(runs: SchedulerLogFixtures.worst + AutomationsSnapshot.moreRuns), previewWorkspaces: [worst]))
            draw("12-automations-empty", .automations, AutomationsSettingsView(previewWorkspaces: []))
        }
        exit(0)
    }
}

/// Fixtures for the Automations page's worst case.
@MainActor
enum AutomationsSnapshot {
    /// 150 more runs behind `SchedulerLogFixtures.worst`'s 50: the model holds 200, the page lists 30 and the strip draws 40.
    static let moreRuns: [SchedulerRun] = (0..<150).map {
        SchedulerLogFixtures.run(-$0 - 1, itemId: "rm-worst", status: $0 % 7 == 0 ? .failed : .ok, minutesAgo: 600 + Double($0) * 30, durationMs: 1200, text: "ok")
    }

    /// `base` with one more reminder whose title and prompt never end, last run failed.
    static func worstWorkspace(_ base: Workspace) -> Workspace {
        var w = base
        var items = w.scheduled ?? ScheduledItems()
        var r = items.reminders[0]
        r.id = "rm-worst"; r.builtin = nil
        r.title = SchedulerLogFixtures.worstTitle.title
        r.when = "Mondays 09:00"
        r.schedule = .cron(expr: "0 9 * * 1")
        r.task = String(repeating: "Check the reconciliation of every Coinbase account against the ledger and list the ones that disagree. ", count: 12)
        r.lastRun = SchedulerLogFixtures.worst.first
        items.reminders = [r]
        items.routines = []
        items.finishedReminders = []
        w.scheduled = items
        return w
    }
}
