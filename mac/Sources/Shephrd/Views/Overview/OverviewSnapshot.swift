import AppKit
import SwiftUI

/// `--render-overview <dir>`: the Overview page off screen with `ImageRenderer` on the demo fixtures plus the standup
/// and cross-project "Needs you" fixtures below, then exits. No window, no server.
/// - `overview.png`: the page at a typical window width (1180 pt content): Updates in a two-column masonry grid, Needs you on the right.
/// - `overview-wide.png`: a wide window (1480 pt).
/// - `overview-wide-hidden.png`: the wide window with the sidebar hidden: the masonry grid goes three columns.
/// - `overview-clear.png`: nothing needs you: the sidebar stays and shows All clear.
/// - `overview-narrow.png`: a narrow width (760 pt): one column of updates, the sidebar folded into "Needs you N".
/// - `overview-narrow-open.png`: the same with that button pressed: the sidebar over the updates.
/// - `overview-slack-connect.png`, `overview-slack-empty.png`: the Slack card (first tile) not connected, and with nothing
///   to triage (the card is left out: the projects start top left).
/// The Slack card's demo summary is made up (`SlackSummary.demo()`): no real Slack content is ever rendered.
@MainActor
enum OverviewSnapshot {
    static let now = Date().timeIntervalSince1970 * 1000
    static func ago(_ minutes: Double) -> Double { now - minutes * 60_000 }

    /// One standup per project, across the demo Workspaces (`StandupFixtures`, shared with the iPhone's `-standupFixture`).
    static func standups() -> [Standup] { StandupFixtures.standups(now: now) }

    /// Two demo Workspaces only the render adds, so six projects fill the grid.
    static func moreWorkspaces() -> [Workspace] {
        [Workspace(id: "wE", name: "docs-site", root: nil, orchestrators: [], workspaceAgentId: nil, profile: nil),
         Workspace(id: "wF", name: "billing-service", root: nil, orchestrators: [], workspaceAgentId: nil, profile: nil)]
    }

    /// A Needs-you item in each of two more Workspaces, so the page shows grouping by project.
    static func moreAttention() -> [AttentionItem] {
        [
            AttentionItem(id: "blocked:wB:vault.lead", workspaceId: "wB", kind: .blocked,
                          title: "Vault upgrade: Deploy the upgrade to Sepolia first, or straight to mainnet?",
                          summary: "The fork test passes. Sepolia adds a day; the storage layout diff is clean either way.", at: ago(7),
                          orchestratorId: "wB:vault", paneId: "wB:vault.lead", requestId: nil, pr: nil,
                          options: [PromptOption(key: "1", label: "Sepolia first", description: "Deploy, soak for a day, then mainnet."),
                                    PromptOption(key: "2", label: "Straight to mainnet", description: nil)],
                          actions: ["answer", "open", "dismiss"]),
            AttentionItem(id: "done:wC:gate", workspaceId: "wC", kind: .done, title: "Gate rules plan is approved and parked",
                          summary: "Nothing left to do until the verdict table lands. Close the session, or keep it for wave 2.", at: ago(40),
                          orchestratorId: "wC:gate", paneId: nil, requestId: nil, pr: nil, options: [], actions: ["open", "close", "dismiss"]),
        ]
    }

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        store.showOverview = true
        store.state?.workspaces += moreWorkspaces()
        for item in moreAttention() { store.attention[item.workspaceId, default: []].append(item) }
        // Cards the server cleared by itself, two Workspaces: the Overview's one "Cleared N" row aggregates them.
        for (i, ws) in store.workspaces.prefix(2).enumerated() {
            store.attentionCleared[ws.id] = [AttentionCleared(
                id: "cleared-\(i)", workspaceId: ws.id, kind: "pr", title: "Merge #\(150 + i)?", label: "Merged #\(150 + i) · auto-dismissed",
                reason: "merged", prs: [], orchestratorId: nil, requestId: nil, at: now - Double(i + 1) * 3_600_000)]
        }
        store.standups = Dictionary(standups().map { ($0.workspaceId, $0) }, uniquingKeysWith: { a, _ in a })
        store.slackSummary = SlackSummary.demo()
        // The sidebar's dragged width and hidden flag are user prefs: render with the defaults, never touching them.
        let closed = DetailColumn(width: .constant(0), hidden: .constant(false), narrowOpen: .constant(false))
        let open = DetailColumn(width: .constant(0), hidden: .constant(false), narrowOpen: .constant(true))
        var ok = true
        ok = write(OverviewView(renderColumn: closed), store: store, width: 1180, to: url, "overview.png") && ok
        ok = write(OverviewView(renderColumn: closed), store: store, width: 1480, to: url, "overview-wide.png") && ok
        let hidden = DetailColumn(width: .constant(0), hidden: .constant(true), narrowOpen: .constant(false))
        ok = write(OverviewView(renderColumn: hidden), store: store, width: 1480, to: url, "overview-wide-hidden.png") && ok
        ok = write(OverviewView(renderColumn: closed), store: store, width: 760, to: url, "overview-narrow.png") && ok
        ok = write(OverviewView(renderColumn: open), store: store, width: 760, to: url, "overview-narrow-open.png") && ok
        // The Slack card's other states: Slack not connected, and nothing new.
        let slack = store.slackSummary
        store.slackSummary = SlackSummary(state: "not-connected", windowStart: slack?.windowStart ?? now, generatedAt: nil, error: nil, team: nil)
        ok = write(OverviewView(renderColumn: closed), store: store, width: 1180, to: url, "overview-slack-connect.png") && ok
        store.slackSummary = SlackSummary(state: "ready", windowStart: slack?.windowStart ?? now, generatedAt: ago(2), source: "model", error: nil, team: "Demo Co")
        ok = write(OverviewView(renderColumn: closed), store: store, width: 1180, to: url, "overview-slack-empty.png") && ok
        store.slackSummary = slack
        let attention = store.attention
        store.attention = [:]
        ok = write(OverviewView(renderColumn: closed), store: store, width: 1180, to: url, "overview-clear.png") && ok
        store.attention = attention
        exit(ok ? 0 : 1)
    }

    /// `--render-overview-tabs <dir>`: the Overview's three subtabs, each under the header's picker (`OverviewTabPicker`).
    /// - `overview-overview.png`: the Overview subtab (the default): Needs you across the Workspaces.
    /// - `overview-supervisor.png`: the Supervisor chat beside the Needs-you dock. Drawn in an
    ///   `NSHostingView` (`writeHosted`): `ImageRenderer` can't draw the chat's scroll view or composer.
    /// - `overview-supervisor-empty.png`: the Supervisor with no messages yet.
    /// - `overview-standup.png`: the Standup subtab: today's Overview, unchanged (`overview.png` is the same page without the picker).
    static func renderTabsAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        store.showOverview = true
        store.state?.workspaces += moreWorkspaces()
        for item in moreAttention() { store.attention[item.workspaceId, default: []].append(item) }
        store.standups = Dictionary(standups().map { ($0.workspaceId, $0) }, uniquingKeysWith: { a, _ in a })
        store.slackSummary = SlackSummary.demo()
        // The Supervisor's own card (`ask_decision`): the dock's "Supervisor" group, on both subtabs.
        store.attention[Supervisor.id] = [CardFixtures.supervisorDecision(ago(3))]
        let column = DetailColumn(width: .constant(0), hidden: .constant(false), narrowOpen: .constant(false))
        var ok = true
        store.overviewTab = .overview
        ok = writeHosted(tabbed(column, .overview), store: store, width: 1180, to: url, "overview-overview.png") && ok
        store.overviewTab = .supervisor
        ok = writeHosted(tabbed(column, .supervisor), store: store, width: 1180, to: url, "overview-supervisor.png") && ok
        let chat = store.transcripts[Supervisor.paneId]
        store.transcripts[Supervisor.paneId] = nil
        ok = writeHosted(tabbed(column, .supervisor), store: store, width: 1180, to: url, "overview-supervisor-empty.png") && ok
        store.transcripts[Supervisor.paneId] = chat
        store.overviewTab = .standup
        ok = write(tabbed(column, .standup), store: store, width: 1180, to: url, "overview-standup.png") && ok
        exit(ok ? 0 : 1)
    }

    /// A page under a plain stand-in for the window's Overview header (the real one has a window drag area, which
    /// `ImageRenderer` can't draw).
    @MainActor private static func tabbed(_ column: DetailColumn, _ tab: OverviewTab) -> some View {
        VStack(spacing: 0) {
            HStack(spacing: 8) {
                OverviewTabPicker()
                Spacer()
            }
            .padding(.leading, 16)
            .frame(height: Theme.tabStripHeight)
            .background(Theme.canvas)
            .overlay(alignment: .bottom) { Rectangle().fill(Theme.line).frame(height: 1) }
            OverviewPage(renderColumn: column, tab: tab)
        }
    }

    /// A window's height: the page is two scrolling columns now, so it is drawn at a fixed height, like a window.
    static let height: CGFloat = 960

    /// For the pages with a real `ChatView`: its transcript is an `NSScrollView` and its composer an `NSTextView`, which
    /// `ImageRenderer` leaves blank. So the page is drawn in an `NSHostingView` inside a borderless window that is never
    /// shown, as `SideChatSnapshot` does (the Supervisor PNGs were empty below the header without it).
    private static func writeHosted<V: View>(_ view: V, store: AppStore, width: CGFloat, to dir: URL, _ name: String) -> Bool {
        let size = NSSize(width: width, height: height)
        let host = NSHostingView(rootView: view
            .frame(width: width, height: height)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, RenderAppearance.scheme))
        host.appearance = RenderAppearance.ns
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = RenderAppearance.ns
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        // Let SwiftUI finish its first passes (the chat scrolls to its end) before drawing.
        RunLoop.main.run(until: Date().addingTimeInterval(0.6))
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return false }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: dir.appendingPathComponent(name))
        print("\(dir.appendingPathComponent(name).path)  \(Int(size.width))×\(Int(size.height)) pt")
        return true
    }

    private static func write<V: View>(_ view: V, store: AppStore, width: CGFloat, to dir: URL, _ name: String) -> Bool {
        let r = ImageRenderer(content: view.frame(width: width, height: height)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, RenderAppearance.scheme))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: width, height: height)
        let file = dir.appendingPathComponent(name)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
