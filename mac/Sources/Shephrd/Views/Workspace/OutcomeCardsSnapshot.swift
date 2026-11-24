import AppKit
import SwiftUI

/// `--render-outcome-cards <dir>`: the Needs-you card for each Session outcome, off screen with `ImageRenderer` on the
/// demo fixtures plus the outcome fixtures below, then exits. No window, no server.
/// - `outcome-pr.png`: a `pr` Session's card (today's: Merge with the inline confirm).
/// - `outcome-plan.png`, `outcome-plan-changes.png`: "Review plan" (Approve / Request changes, and the note field).
/// - `outcome-ops-act.png`, `outcome-ops-result.png`: "Needs you to act" with the command, and a verified TestFlight link.
/// - `outcome-answer.png`: the answer with Got it.
@MainActor
enum OutcomeCardsSnapshot {
    static let t0 = Date().timeIntervalSince1970 * 1000 - 4 * 60_000

    static func items() -> [AttentionItem] {
        func item(_ kind: AttentionKind, _ id: String, _ title: String, _ d: OutcomeDelivery, _ actions: [String]) -> AttentionItem {
            AttentionItem(id: "outcome:\(id)", workspaceId: "wA", kind: kind, title: title, summary: d.summary, at: d.deliveredAt,
                          orchestratorId: nil, paneId: nil, requestId: id, pr: nil, options: [], actions: actions, delivery: d)
        }
        return [
            item(.plan, "req_plan", "Review plan: Price alerts for signals",
                 OutcomeDelivery(outcome: .plan, summary: "Alerts reuse the share-links pipeline: a `price_alerts` table, one worker that checks quotes every minute, and a push through the existing notifier. Three PRs, about two days; the open question is whether alerts fire once or re-arm.",
                                 artifactId: "art-5f1c2a9e0b44", path: nil, link: nil, details: nil, command: nil, orchestratorId: nil, deliveredAt: t0),
                 ["approve", "request-changes", "dismiss"]),
            item(.ops, "req_ops_act", "Needs you to act: TestFlight upload",
                 OutcomeDelivery(outcome: .ops, summary: "Build 0.4.0 (57) is archived and signed. App Store Connect wants a fresh 2FA session before the upload, and that has to be you.",
                                 artifactId: nil, path: nil, link: nil, details: nil, command: "asc auth login && asc builds upload --ipa build/Capacitr.ipa", orchestratorId: nil, deliveredAt: t0 - 60_000),
                 ["done", "retry", "dismiss"]),
            item(.ops, "req_ops_done", "Done: TestFlight upload",
                 OutcomeDelivery(outcome: .ops, summary: "Uploaded and processed: the build is live for the internal testers group.",
                                 artifactId: nil, path: nil, link: "https://testflight.apple.com/join/Qx7pL2aB", details: "Version 0.4.0 (57) · processed in 6 min · 12 internal testers", command: nil, orchestratorId: nil, deliveredAt: t0 - 120_000),
                 ["done", "retry", "dismiss"]),
            item(.answer, "req_answer", "Answer: Why does the candle chart jitter?",
                 OutcomeDelivery(outcome: .answer, summary: "It re-sorts the whole series on every tick: `CandleSeries.append` (src/chart/series.ts:88) calls `sort()` instead of inserting in place, so 5,000 candles re-layout 4× a second. Inserting in place and memoising the y-range removes it; nothing else re-renders.",
                                 artifactId: nil, path: nil, link: nil, details: nil, command: nil, orchestratorId: nil, deliveredAt: t0 - 180_000),
                 ["acknowledge", "dismiss"]),
        ]
    }

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        store.selectedWorkspaceId = "wA"
        // The plan card names its artifact by title.
        store.artifacts["wA", default: []].append(Artifact(id: "art-5f1c2a9e0b44", workspaceId: "wA", orchestratorId: nil, ownerName: "Price alerts",
                                                           title: "Price alerts for signals — plan", kind: .plan, format: .markdown, summary: nil,
                                                           files: 1, bytes: 9_400, version: 1, createdAt: t0, updatedAt: t0, path: "/api/artifacts/art-5f1c2a9e0b44/"))
        let outcomes = items()
        var ok = true
        if let pr = store.attentionItems("wA").first(where: { $0.kind == .pr && $0.actions.contains("merge") }) {
            ok = write(NeedsYouCard(item: pr, index: 0, count: 4), store: store, to: url, "outcome-pr.png") && ok
        } else {
            FileHandle.standardError.write(Data("render-outcome-cards: no PR card in the demo fixtures\n".utf8))
            ok = false
        }
        let shots: [(String, AttentionItem, OutcomeDecisionKind?)] = [
            ("outcome-plan.png", outcomes[0], nil),
            ("outcome-plan-changes.png", outcomes[0], .requestChanges),
            ("outcome-ops-act.png", outcomes[1], nil),
            ("outcome-ops-result.png", outcomes[2], nil),
            ("outcome-answer.png", outcomes[3], nil),
        ]
        for (i, (name, item, noting)) in shots.enumerated() {
            ok = write(NeedsYouCard(item: item, index: min(i + 1, 3), count: 4, outcomeNoting: noting), store: store, to: url, name) && ok
        }
        exit(ok ? 0 : 1)
    }

    private static func write(_ card: NeedsYouCard, store: AppStore, to dir: URL, _ name: String) -> Bool {
        let r = ImageRenderer(content: card.padding(16).frame(width: 380).background(Theme.surface)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: 380, height: nil)
        let file = dir.appendingPathComponent(name)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
