import AppKit
import SwiftUI

/// `--render-open-board <dir>`: the "Open board" button on a PR's detail (chat card and chip popover) and on the Needs-you
/// cards, off screen with `ImageRenderer` on fixtures, then exits. No window, no server. Worst cases: a repo name
/// of 70 characters, PR #99999, a long title, failing checks beside Merge, and the armed confirm (the button steps aside).
/// - `detail-<normal|worst|no-repo>.png`: `PRDetail` at 620 pt (no repo and number: no button).
/// - `needs-you-<normal|worst|armed>-<w>.png`: a mergeable PR's card at 300 and 380 pt; `needs-you-failing-<w>.png`: Fix checks.
/// Light or dark: `SHEPHRD_RENDER_APPEARANCE=light`.
@MainActor
enum OpenBoardSnapshot {
    static let longRepo = "an-organisation-with-a-long-name/a-repository-with-an-even-longer-name.js"

    static func summary(repo: String?, number: Int?, title: String, checks: String = "passing") -> PRSummary {
        PRSummary(url: "https://github.com/\(repo ?? "x/y")/pull/\(number ?? 1)", number: number, repo: repo, title: title, state: .open,
                  checks: checks, checkCounts: nil, mergeable: true, reviewDecision: "REVIEW_REQUIRED", head: "feat/open-board", base: "main",
                  additions: 162, deletions: 12, author: "claude", updatedAt: Date().timeIntervalSince1970 * 1000, live: true, mergeItem: nil)
    }

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        var ok = true
        let title = "feat(mac): an Open board button on every pull request card, with a tooltip that says what Whiteboard is"
        let details: [(String, PRSummary)] = [
            ("normal", summary(repo: "makerdock/shephrd", number: 975, title: "Open board button")),
            ("worst", summary(repo: longRepo, number: 99999, title: title, checks: "failing")),
            ("no-repo", summary(repo: nil, number: nil, title: "A PR with no repo or number")),
        ]
        for (name, pr) in details {
            ok = write(PRDetail(pr: pr).padding(16).frame(width: 620).background(Theme.canvas), width: 620, store: store, to: url, "detail-\(name).png") && ok
        }
        var base = NeedsYouNarrowSnapshot.items().first { $0.0 == "done-merge" }!.1
        var worst = base
        worst.pr?.repo = longRepo
        worst.pr?.number = 99999
        var failing = NeedsYouNarrowSnapshot.items().first { $0.0 == "pr-failing" }!.1
        failing.pr?.repo = longRepo
        failing.pr?.number = 99999
        base.pr?.number = 403
        for width in [300, 380] as [CGFloat] {
            let w = Int(width)
            ok = write(NeedsYouCard(item: base, index: 0, count: 1).frame(width: width).padding(12).background(Theme.surface), width: width + 24, store: store, to: url, "needs-you-normal-\(w).png") && ok
            ok = write(NeedsYouCard(item: worst, index: 0, count: 1).frame(width: width).padding(12).background(Theme.surface), width: width + 24, store: store, to: url, "needs-you-worst-\(w).png") && ok
            ok = write(NeedsYouCard(item: worst, index: 0, count: 1, mergeArmed: true).frame(width: width).padding(12).background(Theme.surface), width: width + 24, store: store, to: url, "needs-you-armed-\(w).png") && ok
            ok = write(NeedsYouCard(item: failing, index: 0, count: 3).frame(width: width).padding(12).background(Theme.surface), width: width + 24, store: store, to: url, "needs-you-failing-\(w).png") && ok
        }
        exit(ok ? 0 : 1)
    }

    private static func write<V: View>(_ view: V, width: CGFloat, store: AppStore, to dir: URL, _ name: String) -> Bool {
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, RenderAppearance.scheme))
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
