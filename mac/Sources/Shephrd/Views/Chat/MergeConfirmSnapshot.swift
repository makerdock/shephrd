import AppKit
import SwiftUI

/// `--render-merge-confirm <dir>`: the inline merge confirm (`MergeControl`) in each state, off screen with `ImageRenderer`
/// on the demo fixtures (PR #2477), then exits. No window, no screen capture, no server.
/// - `needs-you-<state>.png`: the Needs-you card; `pr-card-<state>.png`: the chat's PR card.
/// - `decision-<idle|confirm>.png`: a chat decision whose refs name the PR; `needs-you-blocked-<reason>.png`: the
///   not-mergeable chip (conflicts, draft, checks failing) in place of Merge.
/// - `needs-you-live-<merged|closed|conflicts|conflicts-error>.png`: the card after its live PR status (see below).
/// - states: `idle` (Merge), `confirm` ("Squash-merge #2477? × Confirm"), `merging` (spinner), `merged` (✓), `failed` (error + Retry).
@MainActor
enum MergeConfirmSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        store.selectedWorkspaceId = "wA"
        guard let item = store.attentionItems("wA").first(where: { $0.kind == .pr && $0.actions.contains("merge") }),
              let prURL = item.pr?.url else {
            FileHandle.standardError.write(Data("render-merge-confirm: no mergeable PR in the demo fixtures\n".utf8))
            exit(1)
        }
        let key = AppStore.mergeKey(item)
        let states: [(String, Bool, MergeProgress?)] = [
            ("idle", false, nil),
            ("confirm", true, nil),
            ("merging", false, .merging),
            ("merged", false, .merged),
            ("failed", false, .failed("Pull request is not mergeable: the base branch policy requires a review.")),
        ]
        var ok = true
        for (name, armed, progress) in states {
            store.mergeProgress[key] = progress
            let card = NeedsYouCard(item: item, index: 0, count: 1, mergeArmed: armed).padding(16).frame(width: 380).background(Theme.surface)
            ok = write(card, size: ProposedViewSize(width: 380, height: nil), store: store, to: url, "needs-you-\(name).png") && ok
            let pr = PRCard(url: prURL, mergeArmed: armed).padding(16).frame(width: 640).background(Theme.canvas)
            ok = write(pr, size: ProposedViewSize(width: 640, height: nil), store: store, to: url, "pr-card-\(name).png") && ok
        }
        store.mergeProgress[key] = nil
        // Any card with a PR gets Merge: a chat decision whose refs name one, idle and confirming.
        if var decision = store.attentionItems("wA").first(where: { $0.isChatDecision }) ?? store.attentionItems("wA").first(where: { $0.kind == .approval }) {
            decision.title = "Merge #2477 now, or wait for the design review?"
            decision.summary = "Checks pass and it has no conflicts. The design review is optional for this one."
            decision.options = [
                PromptOption(key: "merge", label: "Merge it", description: "Squash-merge to main; the Session closes itself."),
                PromptOption(key: "wait", label: "Wait for the review", description: nil),
            ]
            decision.pr = item.pr
            decision.mergeBlocker = nil
            decision.actions = ["merge"] + decision.actions.filter { $0 != "merge" }
            for (name, armed) in [("idle", false), ("confirm", true)] {
                let card = NeedsYouCard(item: decision, index: 0, count: 1, mergeArmed: armed).padding(16).frame(width: 380).background(Theme.surface)
                ok = write(card, size: ProposedViewSize(width: 380, height: nil), store: store, to: url, "decision-\(name).png") && ok
            }
        }
        // Not mergeable: the reason as a muted chip where Merge would be.
        let blocked: [(String, String, (inout AttentionPr) -> Void)] = [
            ("conflicts", "conflicts", { $0.mergeable = false }),
            ("draft", "draft", { $0.state = "draft" }),
            ("checks-failing", "checks failing", { $0.checks = "failing" }),
        ]
        for (name, reason, change) in blocked {
            var b = item
            if var pr = b.pr { change(&pr); b.pr = pr }
            b.mergeBlocker = reason
            b.actions = b.actions.filter { $0 != "merge" }
            let card = NeedsYouCard(item: b, index: 0, count: 1).padding(16).frame(width: 380).background(Theme.surface)
            ok = write(card, size: ProposedViewSize(width: 380, height: nil), store: store, to: url, "needs-you-blocked-\(name).png") && ok
        }
        // Live status (`GET /attention/pr-status`): what a card shows once its PR is read again on coming into view.
        // - `live-merged` / `live-closed`: merged or closed elsewhere: "✓ Merged #n" / "Closed #n" beside Dismiss.
        // - `live-conflicts`: conflicting: "Fix conflicts" (its Session is asked to bring main in).
        // - `live-conflicts-error`: a Merge the server refused: one plain line, Details closed, then Fix conflicts.
        let live: [(String, (inout AttentionItem) -> Void)] = [
            ("merged", { $0.pr?.state = "merged"; $0.mergeBlocker = "merged" }),
            ("closed", { $0.pr?.state = "closed"; $0.mergeBlocker = "closed" }),
            ("conflicts", { $0.pr?.mergeable = false; $0.pr?.mergeState = "DIRTY"; $0.mergeBlocker = "conflicts" }),
            ("conflicts-error", { $0.pr?.mergeable = false; $0.pr?.mergeState = "DIRTY"; $0.mergeBlocker = "conflicts" }),
        ]
        for (name, change) in live {
            var b = item
            change(&b)
            b.actions = b.actions.filter { $0 != "merge" }
            if b.prSettled, !b.actions.contains("dismiss") { b.actions.append("dismiss") }
            store.mergeFailures[key] = name == "conflicts-error"
                ? MergeFailure(message: "Can't merge: it conflicts with main.", detail: "X Pull request makerdock/shephrd#2477 is not mergeable: the merge commit cannot be cleanly created.")
                : nil
            let card = NeedsYouCard(item: b, index: 0, count: 1).padding(16).frame(width: 380).background(Theme.surface)
            ok = write(card, size: ProposedViewSize(width: 380, height: nil), store: store, to: url, "needs-you-live-\(name).png") && ok
        }
        store.mergeFailures[key] = nil
        exit(ok ? 0 : 1)
    }

    private static func write<V: View>(_ view: V, size: ProposedViewSize, store: AppStore, to dir: URL, _ name: String) -> Bool {
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, ChatRenderAppearance.scheme))
        r.scale = 2
        r.proposedSize = size
        let file = dir.appendingPathComponent(name)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }
}
