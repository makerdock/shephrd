import AppKit
import SwiftUI

/// `--render-needs-you-narrow <dir>`: one Needs-you card of each kind at the Overview sidebar's widths (300 and 360 pt),
/// off screen with `ImageRenderer` on the demo fixtures, then exits. No window, no server. The footer must lay out at
/// both: labels never wrap, a blocked Merge isn't repeated next to the PR row's pill ("Fix checks" or a lock instead).
/// - `narrow-pr-failing-<w>.png`: a PR card whose checks fail, with a live Session (Fix checks).
/// - `narrow-pr-conflicts-<w>.png`: a PR with conflicts (a lock; the PR row says Conflicts).
/// - `narrow-done-merge-<w>.png`: a Session asking you, with a mergeable PR (Merge).
/// - `narrow-decision-<w>.png`, `narrow-prompt-<w>.png`, `narrow-secret-<w>.png`: a chat decision, a hook-held
///   prompt, a `request_secret` paste field.
/// - `narrow-closed-<w>.png`: a delivered plan whose Session was closed: Open goes to its transcript.
@MainActor
enum NeedsYouNarrowSnapshot {
    static let now = Date().timeIntervalSince1970 * 1000

    static func pr(_ n: Int, checks: String?, mergeable: Bool?) -> AttentionPr {
        AttentionPr(url: "https://github.com/makerdock/totalis-client/pull/\(n)", number: n, repo: "makerdock/totalis-client",
                    title: "fix: a skipped Railway build no longer hangs release:ios", additions: 162, deletions: 12,
                    author: "Utkarshbhimte", state: "open", checks: checks, reviewDecision: nil, mergeable: mergeable, base: "main")
    }

    static func items() -> [(String, AttentionItem)] {
        var failing = AttentionItem(id: "pr:401", workspaceId: "wA", kind: .pr, title: "Review Fix release:ios hanging when Railway skips an unchanged API deploy",
                                    summary: "Running `pnpm release:ios` no longer hangs when Railway skips an unchanged API deploy. PR #401 is open with checks failing and no review yet, so look into the failing checks first, then review it.",
                                    at: now - 19 * 60_000, orchestratorId: "wA:coinbase", paneId: "wA:coinbase.lead", requestId: nil,
                                    pr: pr(401, checks: "failing", mergeable: true), options: [], actions: ["open", "dismiss"])
        failing.mergeBlocker = "checks failing"
        var conflicts = failing
        conflicts.id = "pr:402"
        conflicts.pr = pr(402, checks: "passing", mergeable: false)
        conflicts.mergeBlocker = "conflicts"
        conflicts.summary = "The release fix is green but conflicts with main after #398 moved the deploy script."
        var mergeable = AttentionItem(id: "done:wA:candle", workspaceId: "wA", kind: .done, title: "Candle chart polish is asking you",
                                      summary: "The jitter fix is in #403 and checks pass. Merge it, or should I also memoise the y-range first?",
                                      at: now - 5 * 60_000, orchestratorId: "wA:candle", paneId: "wA:candle.lead", requestId: nil,
                                      pr: pr(403, checks: "passing", mergeable: true), options: [], actions: ["merge", "open", "close", "dismiss"])
        mergeable.mergeBlocker = nil
        let decision = OutcomeCardsSnapshot.chatItems().last!
        let o = { (n: Int, label: String) in PendingPromptOption(n: n, label: label, description: nil) }
        let q = PendingPromptQuestion(header: "Channel", question: "Which channel should the build go to?", options: [o(1, "Stable"), o(2, "Beta"), o(3, "Nightly")], multiSelect: false)
        let prompt = PendingPrompt(id: "snap", paneId: "wA:coinbase.lead", kind: .question, title: "Channel", body: q.question,
                                   options: q.options, multiSelect: false, questions: [q])
        var promptItem = AttentionItem(id: "prompt:snap", workspaceId: "wA", kind: .blocked, title: "Coinbase schema fix: Which channel should the build go to?",
                                       summary: "Channel", at: now - 60_000, orchestratorId: "wA:coinbase", paneId: "wA:coinbase.lead", requestId: nil,
                                       pr: nil, options: [], actions: ["answer", "open"])
        promptItem.prompt = prompt
        let secret = SecretRequest(id: "sec1", name: "RAILWAY_TOKEN", why: "To redeploy the API from the release script.",
                                   target: NSHomeDirectory() + "/code/totalis/.env", who: "Release: handle Railway skip",
                                   paneId: "wA:coinbase.lead", orchestratorId: "wA:coinbase", workspaceId: "wA", createdAt: now, expiresAt: now + 600_000)
        var secretItem = AttentionItem(id: "vault:sec1", workspaceId: "wA", kind: .blocked, title: "Release: handle Railway skip needs RAILWAY_TOKEN",
                                       summary: secret.why, at: now, orchestratorId: "wA:coinbase", paneId: "wA:coinbase.lead", requestId: nil,
                                       pr: nil, options: [], actions: [])
        secretItem.secret = secret
        var closed = OutcomeCardsSnapshot.items()[0]
        closed.closedId = "cs_05cde71c"
        closed.actions = ["approve", "request-changes", "open", "dismiss"]
        return [("pr-failing", failing), ("pr-conflicts", conflicts), ("done-merge", mergeable), ("decision", decision),
                ("prompt", promptItem), ("secret", secretItem), ("closed", closed)]
    }

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        var ok = true
        for width in [300, 360] as [CGFloat] {
            for (name, item) in items() {
                ok = write(NeedsYouCard(item: item, index: 0, count: 3), store: store, width: width, to: url, "narrow-\(name)-\(Int(width)).png") && ok
            }
        }
        exit(ok ? 0 : 1)
    }

    private static func write(_ card: NeedsYouCard, store: AppStore, width: CGFloat, to dir: URL, _ name: String) -> Bool {
        let r = ImageRenderer(content: card.frame(width: width).padding(12).background(Theme.surface)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: width + 24, height: nil)
        let file = dir.appendingPathComponent(name)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
