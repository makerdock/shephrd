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
@MainActor
enum OverviewSnapshot {
    static let now = Date().timeIntervalSince1970 * 1000
    static func ago(_ minutes: Double) -> Double { now - minutes * 60_000 }

    /// One standup per project, across the demo Workspaces (wA capacitr-app, wB capacitr-contracts, wC levanto-sage).
    static func standups() -> [Standup] {
        let gh = "https://github.com/Capacitr-Inc/capacitr-app/pull/"
        return [
            Standup(id: "wA", workspaceId: "wA", needsYou: true, agents: 4,
                    done: ["Merged the share-link preview API and its cache (#2471)", "Wallet connect retry shipped and closed",
                           "Feed freshness score landed behind a flag"],
                    doing: ["Share links: scan details and the PR review, wave 3 of 4",
                            "Feed ranking v2: ranking by freshness, 3 of 5 todos merged"],
                    blocked: ["Coinbase venue fix: backfill the 41,208 old rows, or only fix new writes?",
                              "#2479 has failing checks"],
                    next: ["Review and merge #2477", "Share links wave 4: the public page"],
                    prs: [StandupPr(url: gh + "2477", number: 2477, state: "open", checks: "passing"),
                          StandupPr(url: gh + "2479", number: 2479, state: "open", checks: "failing"),
                          StandupPr(url: gh + "2481", number: 2481, state: "draft", checks: "pending")],
                    lastActiveAt: ago(1), generatedAt: ago(1), source: "model"),
            Standup(id: "wB", workspaceId: "wB", needsYou: true, agents: 2,
                    done: ["The vault's storage layout diff is clean"],
                    doing: ["Upgrade test against a mainnet fork", "Audit finding M-2: the reentrancy guard on withdraw"],
                    blocked: ["Deploy the upgrade to Sepolia first, or straight to mainnet?"],
                    next: ["Deploy the vault upgrade"],
                    lastActiveAt: ago(3), generatedAt: ago(2), source: "model"),
            Standup(id: "wC", workspaceId: "wC", agents: 1,
                    done: ["Gate rules plan approved"], doing: [], blocked: [],
                    next: ["Wave 2 once the verdict table lands"],
                    lastActiveAt: ago(26 * 60), generatedAt: ago(20), source: "facts"),
            // Three more, long and short, so the masonry grid has cards of mixed heights to pack.
            Standup(id: "wD", workspaceId: "wD", agents: 3,
                    done: ["Slim boot trims the simulator to 1.1 GB", "Metro lanes lease ports per worktree",
                           "Build cache hits on a clean checkout", "Device claims expire after an idle hour"],
                    doing: ["Android emulator slimming, 2 of 4 todos merged"], blocked: [],
                    next: ["Release 0.4 once the emulator work lands"],
                    lastActiveAt: ago(40), generatedAt: ago(30), source: "model"),
            Standup(id: "wE", workspaceId: "wE", agents: 1,
                    done: [], doing: ["Docs site: the API reference pages"], blocked: [], next: [],
                    lastActiveAt: ago(90), generatedAt: ago(60), source: "facts"),
            Standup(id: "wF", workspaceId: "wF", agents: 2,
                    done: ["Invoice PDFs render the tax lines", "Stripe webhooks retry with backoff"],
                    doing: ["Proration for mid-cycle plan changes", "Dunning emails: the third reminder"],
                    blocked: [],
                    next: ["Ship proration behind a flag", "Backfill invoices for October"],
                    lastActiveAt: ago(3 * 60), generatedAt: ago(2 * 60), source: "model"),
        ]
    }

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
        store.standups = Dictionary(standups().map { ($0.workspaceId, $0) }, uniquingKeysWith: { a, _ in a })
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
        let attention = store.attention
        store.attention = [:]
        ok = write(OverviewView(renderColumn: closed), store: store, width: 1180, to: url, "overview-clear.png") && ok
        store.attention = attention
        exit(ok ? 0 : 1)
    }

    /// A window's height: the page is two scrolling columns now, so it is drawn at a fixed height, like a window.
    static let height: CGFloat = 960

    private static func write(_ view: OverviewView, store: AppStore, width: CGFloat, to dir: URL, _ name: String) -> Bool {
        let r = ImageRenderer(content: view.frame(width: width, height: height)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark))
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
