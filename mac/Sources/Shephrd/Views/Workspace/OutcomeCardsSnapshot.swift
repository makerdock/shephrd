import AppKit
import SwiftUI

/// `--render-outcome-cards <dir>`: the Needs-you card for each Session outcome, off screen with `ImageRenderer` on the
/// demo fixtures plus the outcome fixtures below, then exits. No window, no server.
/// - `outcome-pr.png`: a `pr` Session's card (today's: Merge with the inline confirm).
/// - `outcome-plan.png`, `outcome-plan-changes.png`: "Review plan" (Approve / Request changes, and the note field).
/// - `outcome-ops-act.png`, `outcome-ops-result.png`: "Needs you to act" with the command, and a verified TestFlight link.
/// - `outcome-answer.png`: the answer with Got it.
/// - `chat-answer.png`, `chat-answers.png`, `chat-decision.png`: cards from the Workspace agent's chat (chat-cards.ts):
///   one answer with its chips, a burst folded into one card, and a decision with quick replies.
/// - `media-card.png`, `media-viewer.png`: a delivered ops card with its QA media (three thumbnails, a video, "+2"), and
///   the full-size viewer. The thumbnails are the screenshots in docs/screens (run from the repo or `mac/`).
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
                                 artifactId: nil, path: nil, link: nil, details: nil, command: "asc auth login && asc builds upload --ipa build/Lumen.ipa", orchestratorId: nil, deliveredAt: t0 - 60_000),
                 ["approve-step", "not-now", "done", "dismiss"]),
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

    /// Cards from the Workspace agent's chat: an answer, a burst of three, and a decision.
    static func chatItems() -> [AttentionItem] {
        let pane = "agent:wA"
        func anchor(_ ago: Double) -> ChatAnchor { ChatAnchor(paneId: pane, at: t0 - ago, messageId: nil) }
        let pr18 = ChatCardRef(kind: "pr", label: "#18", url: "https://github.com/makerdock/shephrd/pull/18", id: nil)
        let pr20 = ChatCardRef(kind: "pr", label: "#20", url: "https://github.com/makerdock/shephrd/pull/20", id: nil)
        let lag = ChatCardRef(kind: "session", label: "Mac app UI lag", url: nil, id: "wA:lag")
        let q1 = ChatQuestion(kind: "answer", question: "#18 and #20 are the same?", refs: [pr18, pr20, lag], anchor: anchor(0))
        let a1 = "No. #18 pages the chat so long transcripts stop re-rendering; #20 only debounces the Needs-you rebuild. They touch different files and can merge in either order."
        let q2 = ChatQuestion(kind: "answer", question: "How are we getting the text from all the sessions?", refs: [], anchor: anchor(60_000))
        let a2 = "Each Session's Claude Code transcript (JSONL) is tailed every 1.5 s by `TranscriptTracker`, and herdr's pane read is the fallback for other harnesses."
        let q3 = ChatQuestion(kind: "answer", question: "Is the TestFlight build out?", refs: [], anchor: anchor(120_000))
        let a3 = "Yes: 0.4.0 (57) is live for internal testers since 10:42."
        func answer(_ id: String, _ q: ChatQuestion, _ a: String) -> AttentionItem {
            AttentionItem(id: "outcome:\(id)", workspaceId: "wA", kind: .answer, title: q.question, summary: a, at: q.anchor.at,
                          orchestratorId: nil, paneId: nil, requestId: id, pr: nil, options: [], actions: ["acknowledge", "dismiss"],
                          delivery: OutcomeDelivery(outcome: .answer, summary: a, orchestratorId: nil, deliveredAt: q.anchor.at), chat: q)
        }
        let single = answer("req_q1", q1, a1)
        var burst = single
        burst.id = "answers:req_q3"
        burst.title = "3 answers"
        burst.group = [("req_q1", q1, a1), ("req_q2", q2, a2), ("req_q3", q3, a3)].map {
            AttentionGroupEntry(id: "outcome:\($0.0)", requestId: $0.0, title: $0.1.question, summary: $0.2, at: $0.1.anchor.at, chat: $0.1)
        }
        let choices = [ChatChoice(key: "c1", label: "Merge", reply: "Merge #24", description: "Squash-merge to main; the Session closes itself."),
                       ChatChoice(key: "c2", label: "Not now", reply: nil, description: nil)]
        let dq = ChatQuestion(kind: "decision", question: "Merge #24 (put Confirm right-most)?", refs: [ChatCardRef(kind: "pr", label: "#24", url: "https://github.com/makerdock/shephrd/pull/24", id: nil)],
                              anchor: anchor(30_000), choices: choices, context: "Checks pass and it is a 6-line change to the inline confirm.", chosen: nil)
        let decision = AttentionItem(id: "ask:req_d1", workspaceId: "wA", kind: .approval, title: dq.question, summary: dq.context ?? "", at: dq.anchor.at,
                                     orchestratorId: nil, paneId: nil, requestId: "req_d1", pr: nil,
                                     options: choices.map { PromptOption(key: $0.key, label: $0.label, description: $0.description) },
                                     actions: ["answer", "dismiss"], chat: dq)
        return [single, burst, decision]
    }

    /// A TestFlight delivery with five QA shots and a recording (`AttentionItem.media`).
    static func mediaItem() -> AttentionItem {
        let names = ["chat-answer", "chat-decision", "outcome-plan", "outcome-ops-result", "chat-answers"]
        var media = names.map { AttentionMedia(kind: "image", url: "https://github.com/user-attachments/assets/\($0)", caption: "\($0.replacingOccurrences(of: "-", with: " ").capitalized), dark mode", width: nil, height: nil, source: "report") }
        media.insert(AttentionMedia(kind: "video", url: "https://github.com/user-attachments/assets/flow", caption: "Got it on a folded burst", width: nil, height: nil, source: "pr"), at: 1)
        let d = OutcomeDelivery(outcome: .ops, summary: "Build 0.4.0 (58) is in TestFlight with the new Needs-you cards. Screens and a recording of the answer flow are attached.",
                                artifactId: nil, path: nil, link: "https://testflight.apple.com/join/Qx7pL2aB", details: "Version 0.4.0 (58) · 12 internal testers", command: nil,
                                media: media, orchestratorId: nil, deliveredAt: t0)
        return AttentionItem(id: "outcome:req_media", workspaceId: "wA", kind: .ops, title: "Done: TestFlight upload", summary: d.summary, at: t0,
                             orchestratorId: nil, paneId: nil, requestId: "req_media", pr: nil, options: [], actions: ["done", "retry", "dismiss"],
                             delivery: d, media: media)
    }

    /// The fixture thumbnails: the repo's own card screenshots (docs/screens), else a plain tile.
    static func seedThumbnails(_ item: AttentionItem, store: AppStore) {
        let cwd = FileManager.default.currentDirectoryPath
        for m in item.media ?? [] {
            guard let url = MediaDecode.resolve(m.url, base: store.api.baseURL) else { continue }
            let name = url.lastPathComponent
            let file = ["\(cwd)/docs/screens/outcome-cards/\(name).png", "\(cwd)/../docs/screens/outcome-cards/\(name).png", "\(cwd)/docs/screens/outcome-cards/chat-answers.png", "\(cwd)/../docs/screens/outcome-cards/chat-answers.png"]
                .first { FileManager.default.fileExists(atPath: $0) }
            guard let file, let data = FileManager.default.contents(atPath: file), let cg = MediaDecode.full(data) else { continue }
            // The chat's image cache, which the card's thumbnails and the viewer read (`CardMediaView`).
            ChatMediaCache.shared.seed(NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height)), for: ChatMedia(attention: m))
        }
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
        for (i, (name, item)) in zip(["chat-answer.png", "chat-answers.png", "chat-decision.png"], chatItems()).enumerated() {
            ok = write(NeedsYouCard(item: item, index: i, count: 3), store: store, to: url, name) && ok
        }
        let media = mediaItem()
        seedThumbnails(media, store: store)
        ok = write(NeedsYouCard(item: media, index: 0, count: 2), store: store, to: url, "media-card.png") && ok
        // The card's viewer is the chat's (`ChatMediaViewer`), on the card's images.
        let images = ChatMedia.card(media.media ?? []).filter { $0.kind == .image }
        let viewer = ChatMediaViewer(state: ChatMediaViewerState(items: images, index: 0), close: {}, move: { _ in })
        ok = writeView(viewer.frame(width: 760, height: 540), store: store, to: url, "media-viewer.png", width: 760) && ok
        exit(ok ? 0 : 1)
    }

    /// `--render-card-fixtures <dir>`: `CardFixtures` with the server's short text (ops, PR, decision) as
    /// `fixture-<kind>.png`, the stuck-prompt cards as `fixture-stuck-<trust|permission|unknown>.png`, plus the ops card
    /// with Details open, then exits.
    static func renderFixturesAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        store.selectedWorkspaceId = "wA"
        var ok = true
        for (name, item) in zip(["fixture-ops.png", "fixture-pr.png", "fixture-decision.png"], CardFixtures.items(shortText: true)) {
            ok = write(NeedsYouCard(item: item, index: 0, count: 3), store: store, to: url, name) && ok
        }
        // Stuck on a terminal prompt: an idea's folder trust, a destructive Bash permission, a Devin scope
        // permission (a pane herdr never reports `blocked`), a screen with a reply box.
        for (name, item) in zip(["fixture-stuck-trust.png", "fixture-stuck-permission.png", "fixture-stuck-devin.png", "fixture-stuck-unknown.png"], CardFixtures.stuck()) {
            ok = write(NeedsYouCard(item: item, index: 0, count: 4, paging: false), store: store, to: url, name) && ok
        }
        // The ops card with Details open: the full report is still one click away.
        if let ops = CardFixtures.items(shortText: true).first {
            ok = write(NeedsYouCard(item: ops, index: 0, count: 3, detailsOpen: true), store: store, to: url, "fixture-ops-details.png") && ok
        }
        exit(ok ? 0 : 1)
    }

    /// `--render-card-json <cards.json> <dir>`: real Needs-you cards, as the server sent them (`GET
    /// /api/workspaces/:id/attention`, a JSON array of `AttentionItem`), each as `card-<n>.png`, then exits. The cloud
    /// e2e (`server/scripts/cloud-e2e.ts`) saves the cards a box raised; this draws them exactly as the app does.
    static func renderJSONAndExit(json: String, to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        guard let data = FileManager.default.contents(atPath: json) else {
            FileHandle.standardError.write(Data("can't read \(json)\n".utf8))
            exit(1)
        }
        let items: [AttentionItem]
        do {
            items = try JSONDecoder().decode([AttentionItem].self, from: data)
        } catch {
            FileHandle.standardError.write(Data("\(json) is not a list of cards: \(error)\n".utf8))
            exit(1)
        }
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        store.connection = .demo
        var ok = !items.isEmpty
        for (n, item) in items.enumerated() {
            ok = write(NeedsYouCard(item: item, index: n, count: items.count), store: store, to: url, "card-\(n + 1).png") && ok
        }
        exit(ok ? 0 : 1)
    }

    private static func writeView(_ view: some View, store: AppStore, to dir: URL, _ name: String, width: CGFloat) -> Bool {
        let r = ImageRenderer(content: view.environment(store).environment(\.renderingSnapshot, true).environment(\.colorScheme, RenderAppearance.scheme))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: width, height: nil)
        let file = dir.appendingPathComponent(name)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }

    private static func write(_ card: NeedsYouCard, store: AppStore, to dir: URL, _ name: String) -> Bool {
        let r = ImageRenderer(content: card.padding(16).frame(width: 380).background(Theme.surface)
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, RenderAppearance.scheme))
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
