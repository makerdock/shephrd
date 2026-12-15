import AppKit
import SwiftUI

/// `--render-workspace-drawer <dir>`: the Workspace page's right column, chip and side drawer off screen on the demo
/// fixtures (dark), then exits. Nothing is drawn on screen.
/// - `1-column-before.png` / `2-column-after.png`: the right column as it was (Needs you titled twice, then Automations,
///   Prod watch, Artifacts) and as it is (one header, the card's "1 of N", Artifacts).
/// - `3-chip-*.png`: the header with the chip closed and open, the narrow icon-only one, and the chip with Prod watch on.
/// - `4-page-drawer-open.png`: the whole page with the drawer open over it.
/// - `5-drawer-all-open.png`: the drawer with every section open. `6-drawer-default.png`: first launch (two open).
/// - `7-drawer-worst-case.png`: 20 reminders, 14 requests, a long playbook, Prod watch with 11 sources and 9 anomalies.
/// - `8-drawer-empty.png`: nothing scheduled, no requests, an empty playbook, Prod watch off and no sources.
@MainActor
enum WorkspaceDrawerSnapshot {
    static let all = Set(DrawerSection.allCases.map(\.rawValue))
    private static let now = Date().timeIntervalSince1970 * 1000

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        store.selectedWorkspaceId = "wA"
        guard var ws = store.workspaces.first(where: { $0.id == "wA" }) else { exit(1) }
        store.artifacts["wA"] = artifacts()
        let pw = ProdWatchModel(ProdWatchFixtures.withAnomalies())
        store.playbooks[AppStore.playbookKey("wA")] = PlaybookView(
            workspaceId: "wA", global: "Be brief.", workspace: "Ship small PRs.", effective: "# How this agent works\n\n- Ask before touching billing.\n- Open one PR per ticket and keep it small.\n- Report to the user when a PR is up, with a screenshot.\n- Never push to main.\n- Prefer the team's existing helpers over new ones.\n- Say what you could not verify.\n- Keep the standup honest: done, doing, needs you, next.\n- Check Prod watch before a release.\n- Stop and ask when a request is ambiguous.",
            defaultText: "Be brief.")

        // Right column, before and after.
        let count = store.attentionItems("wA").count + store.systemCards.count
        shot("1-column-before", store: store, width: Theme.rightPanelWidth, out: out) {
            VStack(alignment: .leading, spacing: 0) {
                NeedsYouBarHeader(count: count).padding(.horizontal, 2).padding(.top, 8).padding(.bottom, 12)
                VStack(alignment: .leading, spacing: 22) {
                    NeedsYouView(workspace: ws)
                    ScheduledList(workspace: ws)
                    WorkspaceProdWatchSection(workspace: ws, model: pw)
                    WorkspaceArtifactsSection(workspace: ws)
                }
            }.padding(12)
        }
        shot("2-column-after", store: store, width: Theme.rightPanelWidth, out: out) { WorkspaceColumnSnapshot(workspace: ws).padding(12) }

        // The chip.
        let chipWidth: [(String, CGFloat, Bool)] = [("closed", 840, false), ("open", 840, true), ("narrow", 420, false)]
        for (name, width, open) in chipWidth {
            shot("3-chip-\(name)", store: store, width: width, out: out) {
                WorkspaceHeader(workspace: ws, inVoice: false, drawerOpen: .constant(open), prodWatch: pw)
            }
        }
        let off = ProdWatchModel({ () -> ProdWatchResponse in var r = ProdWatchFixtures.detectOnly(); r.settings.mode = .off; return r }())
        shot("3-chip-prodwatch-off", store: store, width: 840, out: out) {
            WorkspaceHeader(workspace: ws, inVoice: false, drawerOpen: .constant(false), prodWatch: off)
        }

        // The page with the drawer open.
        shot("4-page-drawer-open", store: store, width: 1208, out: out) {
            WorkspaceTabSnapshot(workspace: ws, drawerOpen: true, prodWatch: pw).frame(width: 1208, height: 900)
        }

        // The drawer: every section open, and as a first launch has it.
        shot("5-drawer-all-open", store: store, width: WorkspaceDrawer.width, out: out) {
            WorkspaceDrawer(workspace: ws, prodWatch: pw, close: {}, openOverride: all)
        }
        shot("6-drawer-default", store: store, width: WorkspaceDrawer.width, out: out) {
            WorkspaceDrawer(workspace: ws, prodWatch: pw, close: {}, openOverride: [DrawerSection.scheduled.rawValue, DrawerSection.prodwatch.rawValue])
        }

        // Worst case.
        setScheduled(&ws, store: store, reminders: 20, routines: 3)
        store.requests["wA"] = requests(14)
        store.playbooks[AppStore.playbookKey("wA")] = PlaybookView(
            workspaceId: "wA", global: "g", workspace: "w",
            effective: (1...160).map { "Rule \($0): " + String(repeating: "keep every change small and say what you could not verify; ", count: 3) }.joined(separator: "\n"),
            defaultText: "d", history: [])
        let worstPW = ProdWatchModel(worstProdWatch())
        shot("7-drawer-worst-case", store: store, width: WorkspaceDrawer.width, out: out) {
            WorkspaceDrawer(workspace: ws, prodWatch: worstPW, close: {}, openOverride: all)
        }

        // Empty.
        setScheduled(&ws, store: store, reminders: 0, routines: 0)
        store.requests["wA"] = []
        store.standups["wA"] = nil
        store.playbooks[AppStore.playbookKey("wA")] = PlaybookView(workspaceId: "wA", global: "", workspace: nil, effective: "", defaultText: "")
        let emptyPW = ProdWatchModel({ () -> ProdWatchResponse in var r = ProdWatchFixtures.empty(); r.settings.mode = .off; return r }())
        shot("8-drawer-empty", store: store, width: WorkspaceDrawer.width, out: out) {
            WorkspaceDrawer(workspace: ws, prodWatch: emptyPW, close: {}, openOverride: all)
        }
        exit(0)
    }

    private static func setScheduled(_ ws: inout Workspace, store: AppStore, reminders: Int, routines: Int) {
        let base = store.scheduled(ws)
        var items = ScheduledItems()
        if let r = base.reminders.last, reminders > 0 {
            items.reminders = (0..<reminders).map { i in
                var c = r
                c.id = "rm-w\(i)"
                c.builtin = nil
                c.title = i == 3 ? "Check whether the quarterly reconciliation of the Coinbase backfill finished, then summarise every account that still disagrees with the ledger" : "Reminder \(i + 1): follow up"
                c.nextAt = now + Double(i + 1) * 3_600_000
                return c
            }
        }
        if let r = base.routines.first, routines > 0 {
            items.routines = (0..<routines).map { i in var c = r; c.id = "ro-w\(i)"; return c }
        }
        ws.scheduled = items
        if let i = store.state?.workspaces.firstIndex(where: { $0.id == ws.id }) { store.state?.workspaces[i].scheduled = items }
    }

    private static func requests(_ n: Int) -> [RequestRecord] {
        let statuses: [RequestStatus] = [.open, .inProgress, .review, .done, .cancelled]
        return (0..<n).map { (i: Int) -> RequestRecord in
            RequestRecord(
                id: "rq\(i)", workspaceId: "wA",
                text: i == 1 ? "Rework the whole onboarding so a brand new person who has never connected a repo sees something useful within ten seconds, including the empty states" : "Request \(i + 1): small tweak",
                prompt: nil, status: statuses[i % statuses.count],
                sessions: i % 2 == 0 ? [RequestSession(orchestratorId: "wA:s\(i)", paneId: nil, label: "Session \(i)")] : [],
                prs: i % 3 == 0 ? [RequestPR(url: "https://github.com/acme/app/pull/\(100 + i)", number: 100 + i, title: "a pull request with a rather long title")] : [],
                createdAt: now - Double(i) * 3_600_000, updatedAt: now - Double(i) * 3_000_000)
        }
    }

    private static func worstProdWatch() -> ProdWatchResponse {
        typealias F = ProdWatchFixtures
        let kinds: [DataSourceKind] = [.vercel, .posthog, .sentry, .datadog, .betterstack, .axiom, .supabase, .firebaseCrashlytics, .appstore, .cloudflare, .shephrdJournal]
        let statuses: [DataSourceStatus] = [.connected, .detected, .error, .declined]
        let sources = kinds.enumerated().map { i, k in
            F.source("s-wA-\(k.rawValue)", "wA", k, statuses[i % statuses.count], evidence: ["package.json"], error: i % 4 == 2 ? "401 from the provider" : nil, scanned: 240_000, now: now)
        }
        let states: [AnomalyState] = [.open, .researching, .fixReady, .issueOpened]
        let anomalies = (0..<9).map { (i: Int) in
            F.anomaly("a\(i)", "wA", .errorSpike, i % 2 == 0 ? .high : .medium, states[i % states.count], count: 10 + i * 30, first: Double(i + 2) * F.hour, last: Double(i) * 0.2 * F.hour,
                      summary: i == 0 ? "TypeError: Cannot read properties of undefined (reading 'plan') in /api/checkout while the webhook handler retries the subscription upsert for every customer" : "Error group \(i + 1) in /api/route\(i)", now: now)
        }
        var r = F.withAnomalies(now: now)
        r.state = ProdWatchState(budget: r.state.budget, sources: sources, anomalies: anomalies, lastTickAt: now - 30_000)
        return r
    }

    private static func artifacts() -> [Artifact] {
        func art(_ n: Int, _ title: String, ago: Double, by: String? = nil) -> Artifact {
            let id = "art-" + String(format: "%012x", 0xa1b2c3d4e5 + n)
            let t = now - ago * 60_000
            return Artifact(id: id, workspaceId: "wA", orchestratorId: by == nil ? nil : "wA:t\(n)", ownerName: by ?? "Workspace agent", title: title,
                            kind: n % 3 == 0 ? .plan : .report, format: .html, summary: nil, files: 1, bytes: 12_000, version: 1,
                            createdAt: t - 600_000, updatedAt: t, path: "/api/artifacts/\(id)/")
        }
        return [art(1, "Price alerts for signals: plan", ago: 12, by: "Price alerts"), art(2, "Q4 retention dashboard", ago: 190),
                art(3, "Billing migration comparison", ago: 60 * 24 * 4, by: "Billing")]
    }

    private static func shot<V: View>(_ name: String, store: AppStore, width: CGFloat, out: URL, @ViewBuilder _ content: () -> V) {
        let view = content()
            .frame(width: width, alignment: .topLeading)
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
