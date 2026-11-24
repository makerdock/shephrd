import AppKit
import SwiftUI

/// `--render-overview <dir>`: the Overview page off screen with `ImageRenderer` on the demo fixtures plus the standup
/// and cross-project "Needs you" fixtures below, then exits. No window, no server.
/// - `overview.png`: the page at a typical window width (1180 pt content).
/// - `overview-narrow.png`: the page at a narrow width (640 pt), where the Needs-you cards stack in one column.
/// - `overview-expanded.png`: the same as `overview.png` with the first standup row open.
@MainActor
enum OverviewSnapshot {
    static let now = Date().timeIntervalSince1970 * 1000
    static func ago(_ minutes: Double) -> Double { now - minutes * 60_000 }

    /// One standup per active agent, across the demo Workspaces (wA capacitr-app, wB capacitr-contracts, wC levanto-sage).
    static func standups() -> [Standup] {
        func s(_ id: String, _ ws: String, _ kind: String = "project", orch: String?, _ name: String, branch: String? = nil, status: String,
               needsYou: Bool = false, done: [String] = [], doing: String, blocked: String? = nil, prs: [StandupPr] = [], active: Double) -> Standup {
            Standup(id: id, workspaceId: ws, kind: kind, orchestratorId: orch, name: name, branch: branch, status: status, needsYou: needsYou,
                    done: done, doing: doing, blocked: blocked, prs: prs, lastActiveAt: ago(active), generatedAt: ago(1), source: "model")
        }
        let gh = "https://github.com/Capacitr-Inc/capacitr-app/pull/"
        return [
            s("st-coinbase", "wA", orch: "wA:coinbase", "Coinbase schema fix", branch: "fleet/coinbase-schema", status: "blocked", needsYou: true,
              done: ["Added the nullable `venue_id` column and its index", "Fixed the writer so new rows carry the venue"],
              doing: "Waiting on you: backfill the 41,208 old rows, or only fix new writes?",
              blocked: "Backfill or new writes only: the migration can't run until you choose.",
              prs: [StandupPr(url: gh + "2481", number: 2481, state: "draft", checks: "pending")], active: 18),
            s("st-share", "wA", orch: "wA:share", "Share links staging", branch: "fleet/share-links", status: "working",
              done: ["Wave 2 merged: the preview API and its cache"], doing: "Wave 3 of 4: two Workers on scan details and the PR review",
              prs: [StandupPr(url: gh + "2477", number: 2477, state: "open", checks: "passing"),
                    StandupPr(url: gh + "2479", number: 2479, state: "open", checks: "failing")], active: 1),
            s("st-agent-a", "wA", "workspace", orch: nil, "Workspace agent", status: "working",
              done: ["Closed Wallet connect retry", "Booked a review for wave 4"], doing: "Watching 5 Sessions; nothing new since 10:20", active: 9),
            s("st-vault", "wB", orch: "wB:vault", "Vault upgrade", branch: "fleet/vault-v2", status: "working",
              done: ["Storage layout diff is clean"], doing: "Writing the upgrade test against a mainnet fork", active: 6),
            s("st-audit", "wB", orch: "wB:audit", "Audit fixes", branch: "fix/audit-m2", status: "working",
              doing: "Fixing finding M-2: the reentrancy guard on withdraw", active: 3),
            s("st-feed", "wA", orch: "wA:feed", "Feed ranking v2", branch: "fleet/feed-ranking-v2", status: "working",
              done: ["Freshness score behind a flag"], doing: "Wave 2: ranking by freshness, 3 of 5 todos merged", active: 12),
            s("st-gate", "wC", orch: "wC:gate", "Gate rules", status: "idle", doing: "Idle since its plan was approved", active: 26 * 60),
        ]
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
        for item in moreAttention() { store.attention[item.workspaceId, default: []].append(item) }
        var by: [String: [Standup]] = [:]
        for s in standups() { by[s.workspaceId, default: []].append(s) }
        store.standups = by
        var ok = true
        ok = write(OverviewView(), store: store, width: 1180, to: url, "overview.png") && ok
        ok = write(OverviewView(), store: store, width: 640, to: url, "overview-narrow.png") && ok
        ok = write(OverviewView(expanded: ["st-coinbase"]), store: store, width: 1180, to: url, "overview-expanded.png") && ok
        exit(ok ? 0 : 1)
    }

    private static func write(_ view: OverviewView, store: AppStore, width: CGFloat, to dir: URL, _ name: String) -> Bool {
        let r = ImageRenderer(content: view.frame(width: width)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: width, height: nil)
        let file = dir.appendingPathComponent(name)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
