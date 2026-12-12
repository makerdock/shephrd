import AppKit
import SwiftUI

/// Run-log fixtures: the demo data's logs, and the off-screen render's cases (a normal log, empty, loading, failed, and a
/// worst case: 50 runs, a title that never ends, a 4 KB error with no spaces, result lines far wider than the panel).
enum SchedulerLogFixtures {
    private static let now = Date().timeIntervalSince1970 * 1000

    static func run(_ id: Int, _ kind: SchedulerKind = .reminder, itemId: String = "rm-coinb01", status: SchedulerRunStatus, minutesAgo: Double, durationMs: Double?,
                    text: String?, truncated: Bool = false, trigger: SchedulerTrigger = .schedule) -> SchedulerRun {
        let start = now - minutesAgo * 60_000
        return SchedulerRun(id: id, kind: kind, itemId: itemId, workspaceId: "wA", startedAt: start,
                            finishedAt: durationMs.map { start + $0 }, status: status, trigger: trigger,
                            durationMs: durationMs, text: text, truncated: truncated)
    }

    /// Demo mode's logs, by item.
    static func demoRuns(for t: SchedulerLogTarget) -> [SchedulerRun] {
        switch t.kind {
        case .routine:
            return [run(9, .routine, itemId: t.itemId, status: .ok, minutesAgo: 4, durationMs: 6200, text: "False: PR #412 is still open, checks pending"),
                    run(8, .routine, itemId: t.itemId, status: .skipped, minutesAgo: 14, durationMs: 40, text: "Nothing changed in the Session since the last check"),
                    run(7, .routine, itemId: t.itemId, status: .ok, minutesAgo: 24, durationMs: 5100, text: "False: PR #412 is still open, checks pending")]
        default:
            return [run(5, itemId: t.itemId, status: .ok, minutesAgo: 75, durationMs: 1400, text: "3 moving · 1 stuck · 1 waiting on you"),
                    run(4, itemId: t.itemId, status: .failed, minutesAgo: 195, durationMs: 30_200, text: "health check timed out after 30 s waiting for herdr"),
                    run(3, itemId: t.itemId, status: .ok, minutesAgo: 315, durationMs: 900, text: "no changes")]
        }
    }

    static let target = SchedulerLogTarget(kind: .reminder, itemId: "rm-health0a", workspaceId: "wA", title: "Session health check", detail: "every 2h")

    static let normal: [SchedulerRun] = [
        run(12, status: .fired, minutesAgo: 0.2, durationMs: nil, text: nil),
        run(11, status: .ok, minutesAgo: 75, durationMs: 1_400, text: "3 moving · 1 stuck · 1 waiting on you\n\nBilling fix is waiting on you: it asked which currency to round in."),
        run(10, status: .failed, minutesAgo: 195, durationMs: 30_200, text: "health check timed out after 30 s waiting for herdr\n    at classify (server/src/workspace-agent/health.ts:88:11)\n    at async ReminderScheduler.run (server/src/workspace-agent/reminders.ts:312:15)"),
        run(9, status: .ok, minutesAgo: 315, durationMs: 900, text: "no changes"),
        run(8, status: .skipped, minutesAgo: 60 * 11, durationMs: 40, text: "no handler is registered for the health check"),
        run(7, status: .cancelled, minutesAgo: 60 * 27, durationMs: 12_800, text: nil),
        run(6, status: .ok, minutesAgo: 60 * 30, durationMs: 130_000, text: "2 moving · 2 waiting on you", trigger: .manual),
        run(5, status: .ok, minutesAgo: 60 * 24 * 9, durationMs: 1_100, text: "no changes"),
    ]

    static let worstTitle = SchedulerLogTarget(
        kind: .reminder, itemId: "rm-worst", workspaceId: "wA",
        title: "Check whether the quarterly reconciliation of the Coinbase backfill finished, then summarise every account that still disagrees with the ledger",
        detail: "Mondays 09:00")

    static let worst: [SchedulerRun] = {
        let bigError = "TypeError: " + String(repeating: "Cannot_read_properties_of_undefined_", count: 110) // 4 KB, one unbreakable word
        let wide = "False: " + String(repeating: "PR #412 is still open and its checks are pending, ", count: 6)
        var runs = [run(60, status: .failed, minutesAgo: 3, durationMs: 241_000, text: String(bigError.prefix(4096)), truncated: true),
                    run(59, status: .ok, minutesAgo: 13, durationMs: 86_400_000 + 3_600_000, text: wide),
                    run(58, status: .failed, minutesAgo: 23, durationMs: 0, text: "")]
        runs += (0..<47).map { (i: Int) -> SchedulerRun in
            run(57 - i, status: [.ok, .skipped, .failed, .ok, .cancelled][i % 5], minutesAgo: 33 + Double(i) * 10, durationMs: Double(i * 777 % 9000),
                text: i % 4 == 0 ? nil : "Run \(i + 1): " + wide)
        }
        return runs
    }()
}

/// `--render-scheduler-logs <dir>`: the run-log sidebar off screen on fixtures (dark), then exits. Nothing is drawn on screen.
/// - `1-scheduled-before.png` / `2-scheduled-after.png`: the drawer's Automations card without and with the run-log summary line.
/// - `3-logs.png`: a log with a running run, mixed outcomes and a failed run expanded. `4-logs-expanded-ok.png`: an OK run open.
/// - `5-logs-empty.png`, `6-logs-loading.png`, `7-logs-failed.png`: no runs yet, the first load, a failed load.
/// - `9-logs-fired-one-off.png`: a one-off that already fired, opened from the Automations card's "Fired" group (shown open in `2-scheduled-after.png`).
/// - `8-logs-worst-case.png`: 50 runs, a title that never ends, a 4 KB error with no spaces, result lines far wider than the panel.
@MainActor
enum SchedulerLogsSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        store.selectedWorkspaceId = "wA"
        guard let base = store.workspaces.first(where: { $0.id == "wA" }) else { exit(1) }
        let pw = ProdWatchModel(ProdWatchFixtures.withAnomalies())
        let scheduledOnly: Set<String> = [DrawerSection.scheduled.rawValue]

        // Before: the Automations card with no run summary (older server). After: the demo data, whose items carry `lastRun`.
        var before = base
        if var items = before.scheduled {
            items.reminders = items.reminders.map { var r = $0; r.lastRun = nil; return r }
            items.routines = items.routines.map { var r = $0; r.lastRun = nil; return r }
            items.finishedReminders = []
            before.scheduled = items
        }
        shot("1-scheduled-before", store: store, out: out) { WorkspaceDrawer(workspace: before, prodWatch: pw, close: {}, openOverride: scheduledOnly) }
        shot("2-scheduled-after", store: store, out: out) { WorkspaceDrawer(workspace: base, prodWatch: pw, close: {}, openOverride: scheduledOnly) }

        let t = SchedulerLogFixtures.target
        func logs(_ target: SchedulerLogTarget, _ model: SchedulerLogModel, expanded: Set<Int> = []) -> WorkspaceDrawer {
            WorkspaceDrawer(workspace: base, prodWatch: pw, close: {}, openOverride: scheduledOnly, logsOverride: (target, model, expanded))
        }
        shot("3-logs", store: store, out: out) { logs(t, SchedulerLogModel(runs: SchedulerLogFixtures.normal), expanded: [10]) }
        shot("4-logs-expanded-ok", store: store, out: out) { logs(t, SchedulerLogModel(runs: SchedulerLogFixtures.normal), expanded: [11, 7]) }
        shot("5-logs-empty", store: store, out: out) { logs(t, SchedulerLogModel(runs: [])) }
        shot("6-logs-loading", store: store, out: out) { logs(t, SchedulerLogModel(runs: [], phase: .loading)) }
        shot("7-logs-failed", store: store, out: out) { logs(t, SchedulerLogModel(runs: [], phase: .failed("The Internet connection appears to be offline."))) }
        // A fired one-off, opened from the "Fired" group.
        let firedTarget = SchedulerLogTarget(kind: .reminder, itemId: "rm-fired01", workspaceId: "wA", title: "Ping the team about the release notes", detail: "Fired once")
        shot("9-logs-fired-one-off", store: store, out: out) {
            logs(firedTarget, SchedulerLogModel(runs: [SchedulerLogFixtures.run(2, itemId: "rm-fired01", status: .ok, minutesAgo: 95, durationMs: 800,
                                                                               text: "Delivered to the Workspace agent: Ping the team about the release notes")]), expanded: [2])
        }
        shot("8-logs-worst-case", store: store, out: out) {
            logs(SchedulerLogFixtures.worstTitle, SchedulerLogModel(runs: Array(SchedulerLogFixtures.worst.prefix(20)), nextBefore: 41), expanded: [60, 59])
        }
        exit(0)
    }

    private static func shot<V: View>(_ name: String, store: AppStore, out: URL, @ViewBuilder _ content: () -> V) {
        let view = content()
            .frame(width: WorkspaceDrawer.width, height: 820, alignment: .topLeading)
            .environment(store).environment(\.renderingSnapshot, true)
            .background(Theme.surface).environment(\.colorScheme, RenderAppearance.scheme)
        let host = NSHostingView(rootView: view)
        host.appearance = RenderAppearance.ns
        host.frame = NSRect(origin: .zero, size: host.fittingSize)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        rep.size = host.bounds.size
        try? rep.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent("\(name).png"))
        print(name)
    }
}
