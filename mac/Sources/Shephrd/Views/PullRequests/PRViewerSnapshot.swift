import AppKit
import SwiftUI
import WebKit

/// A made-up PR for the demo (`--demo`), the off-screen renders and the tests: a few files (TypeScript, Swift, Markdown,
/// a rename, a binary image), an open review thread with a reply, a resolved thread, an outdated one, two reviews,
/// conversation comments and checks. Decoded from JSON, as the server sends it, so it also checks the Swift mirror.
enum PRViewerFixtures {
    /// The tab a demo viewer opens on (renders pick it).
    nonisolated(unsafe) static var startTab: PRViewerModel.Tab = .conversation

    static func detail(url: String = "https://github.com/acme/app/pull/412", now: Double = Date().timeIntervalSince1970 * 1000) -> PullRequestDetail {
        let m = 60_000.0
        func t(_ minsAgo: Double) -> Double { (now - minsAgo * m).rounded() }
        let ts = """
        @@ -1,12 +1,16 @@
         import { notify } from './notify';
         import type { Signal } from './types';
        \u{20}
        -export function alertFor(signal: Signal) {
        -  return signal.price > 100 ? 'high' : null;
        +const THRESHOLD = 100;
        +
        +/** The alert a signal raises, if any. */
        +export function alertFor(signal: Signal): 'high' | 'low' | null {
        +  if (signal.price > THRESHOLD) return 'high';
        +  if (signal.price < THRESHOLD / 10) return 'low';
        +  return null;
         }
        \u{20}
         export async function send(signal: Signal) {
           const level = alertFor(signal);
        -  if (level) await notify(level);
        +  if (level) await notify(level, { signal: signal.id });
         }
        """
        let swift = """
        @@ -3,9 +3,12 @@ import SwiftUI
         struct AlertRow: View {
             var alert: PriceAlert
        +    @Environment(\\.colorScheme) private var scheme
        \u{20}
             var body: some View {
        -        Text(alert.title)
        +        HStack(spacing: 6) {
        +            Image(systemName: alert.level == .high ? "arrow.up" : "arrow.down")
        +            Text(alert.title).font(.body.weight(.medium))
        +        }
             }
         }
        """
        let md = """
        @@ -10,3 +10,7 @@ Signals are read every minute.
         ## Alerts
        \u{20}
        -Alerts fire above 100.
        +Alerts fire above the threshold (100) and below a tenth of it.
        +
        +- `high`: the price went over the threshold
        +- `low`: the price fell under a tenth of it
        """
        func j(_ s: String) -> String {
            let d = try! JSONEncoder().encode(s)
            return String(decoding: d, as: UTF8.self)
        }
        let json = """
        {
          "repo": "acme/app", "number": 412, "url": \(j(url)),
          "title": "feat: price alerts for high and low signals",
          "body": "## What\\n\\nAlerts now fire **below** a tenth of the threshold too, and the row shows which way it went.\\n\\n- `alertFor` returns `high`, `low` or `null`\\n- The notification names the signal\\n\\nCloses #398.",
          "state": "open", "draft": false, "author": "price-alerts-bot", "authorAvatarUrl": null,
          "baseRef": "main", "headRef": "feat/price-alerts-low", "headSha": "4f1c2b9e0d7a", "crossRepository": false,
          "mergeable": true, "mergeStateStatus": "CLEAN", "reviewDecision": "CHANGES_REQUESTED",
          "additions": 24, "deletions": 4, "changedFiles": 5,
          "createdAt": \(t(300)), "updatedAt": \(t(8)), "mergedAt": null, "closedAt": null,
          "checksState": "failure",
          "checks": [
            {"name": "build", "workflow": "CI", "status": "completed", "conclusion": "success", "url": "https://github.com/acme/app/actions/runs/1"},
            {"name": "test (node 24)", "workflow": "CI", "status": "completed", "conclusion": "failure", "url": "https://github.com/acme/app/actions/runs/2"},
            {"name": "lint", "workflow": "CI", "status": "in_progress", "conclusion": null, "url": null},
            {"name": "docs", "workflow": null, "status": "completed", "conclusion": "skipped", "url": null}
          ],
          "files": [
            {"path": "src/alerts.ts", "previousPath": null, "status": "modified", "additions": 8, "deletions": 3, "patch": \(j(ts)), "binary": false, "tooLarge": false},
            {"path": "Sources/App/AlertRow.swift", "previousPath": null, "status": "modified", "additions": 5, "deletions": 1, "patch": \(j(swift)), "binary": false, "tooLarge": false},
            {"path": "docs/alerts.md", "previousPath": "docs/signals.md", "status": "renamed", "additions": 4, "deletions": 1, "patch": \(j(md)), "binary": false, "tooLarge": false},
            {"path": "assets/alert-icon.png", "previousPath": null, "status": "added", "additions": 0, "deletions": 0, "patch": null, "binary": true, "tooLarge": false},
            {"path": "fixtures/prices.json", "previousPath": null, "status": "modified", "additions": 7, "deletions": 0, "patch": null, "binary": false, "tooLarge": true}
          ],
          "threads": [
            {"id": "PRRT_open1", "path": "src/alerts.ts", "line": 9, "startLine": null, "originalLine": 9, "side": "RIGHT",
             "isResolved": false, "isOutdated": false, "diffHunk": \(j("@@ -1,12 +1,16 @@\n+export function alertFor(signal: Signal): 'high' | 'low' | null {\n+  if (signal.price > THRESHOLD) return 'high';\n+  if (signal.price < THRESHOLD / 10) return 'low';")), "resolvedBy": null,
             "viewerCanResolve": true, "viewerCanUnresolve": false, "viewerCanReply": true, "commentsTruncated": false,
             "comments": [
               {"id": "c1", "databaseId": 101, "author": "ann", "avatarUrl": null, "body": "Should `low` use its own threshold? A tenth feels arbitrary.\\n\\n```suggestion\\n  if (signal.price < LOW_THRESHOLD) return 'low';\\n```", "createdAt": \(t(60)), "url": null},
               {"id": "c2", "databaseId": 102, "author": "price-alerts-bot", "avatarUrl": null, "body": "Good point, I'll add `LOW_THRESHOLD`.", "createdAt": \(t(40)), "url": null}
             ]},
            {"id": "PRRT_resolved", "path": "Sources/App/AlertRow.swift", "line": 6, "startLine": null, "originalLine": 6, "side": "RIGHT",
             "isResolved": true, "isOutdated": false, "diffHunk": null, "resolvedBy": "ann",
             "viewerCanResolve": false, "viewerCanUnresolve": true, "viewerCanReply": true, "commentsTruncated": false,
             "comments": [{"id": "c3", "databaseId": 103, "author": "ann", "avatarUrl": null, "body": "Unused?", "createdAt": \(t(90)), "url": null}]},
            {"id": "PRRT_outdated", "path": "src/alerts.ts", "line": null, "startLine": null, "originalLine": 5, "side": "RIGHT",
             "isResolved": false, "isOutdated": true, "diffHunk": \(j("@@ -1,6 +1,6 @@\n-export function alertFor(signal: Signal) {\n-  return signal.price > 100 ? 'high' : null;")), "resolvedBy": null,
             "viewerCanResolve": true, "viewerCanUnresolve": false, "viewerCanReply": true, "commentsTruncated": false,
             "comments": [{"id": "c4", "databaseId": 104, "author": "bob", "avatarUrl": null, "body": "Magic number: pull 100 into a constant.", "createdAt": \(t(200)), "url": null}]}
          ],
          "reviews": [
            {"id": "r1", "databaseId": 201, "author": "bob", "avatarUrl": null, "state": "COMMENTED", "body": "", "submittedAt": \(t(199)), "url": null},
            {"id": "r2", "databaseId": 202, "author": "ann", "avatarUrl": null, "state": "CHANGES_REQUESTED", "body": "Close: the `low` threshold needs its own constant, and the test for it is failing.", "submittedAt": \(t(59)), "url": null},
            {"id": "r3", "databaseId": 203, "author": "cy", "avatarUrl": null, "state": "APPROVED", "body": "", "submittedAt": \(t(20)), "url": null}
          ],
          "comments": [
            {"id": "i1", "databaseId": 301, "author": "ann", "avatarUrl": null, "body": "Can we ship this before Friday's release?", "createdAt": \(t(250)), "url": null},
            {"id": "i2", "databaseId": 302, "author": "price-alerts-bot", "avatarUrl": null, "body": "Yes. Fixing the review comments now.", "createdAt": \(t(30)), "url": null}
          ],
          "session": {"orchestratorId": "wA:t1", "name": "Price alerts", "requestId": "req_1", "live": true, "closedId": null},
          "truncated": {"files": false, "threads": false, "reviews": false, "comments": false, "checks": false},
          "viewer": "you", "viewerCanMerge": true, "readAt": \(now)
        }
        """
        return try! JSONDecoder().decode(PullRequestDetail.self, from: Data(json.utf8))
    }
}

/// `--render-pr-viewer <dir>`: the PR viewer over the real window (`RootView`, demo fixtures) on its Conversation,
/// Files changed and Checks tabs, light and dark, then exits. A WKWebView draws out of process, which `cacheDisplay`
/// can't see, so its own `takeSnapshot` is drawn over the bitmap (as `ArtifactReaderPaneTests` does).
@MainActor
enum PRViewerSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let ok = render(to: URL(fileURLWithPath: dir, isDirectory: true))
        exit(ok ? 0 : 1)
    }

    /// Renders every shot into `out`; false when one failed (no web content, no window).
    @discardableResult
    static func render(to out: URL, size: NSSize = NSSize(width: 1440, height: 900)) -> Bool {
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        _ = NSApplication.shared
        if NSApp.activationPolicy() != .accessory { NSApp.setActivationPolicy(.accessory) }
        var ok = true
        for tab in [PRViewerModel.Tab.conversation, .files, .checks] {
            for dark in [false, true] {
                PRViewerFixtures.startTab = tab
                let store = AppStore(demo: true, prefs: UserDefaults(suiteName: "PRViewerSnapshot")!)
                DemoData.load(into: store)
                store.connection = .demo
                store.showOverview = false
                store.select(tab: .workspaceAgent)
                let layout = LayoutPrefs(defaults: UserDefaults(suiteName: "PRViewerSnapshot")!)
                layout.sideChatOpen = true
                let url = "https://github.com/acme/app/pull/412"
                store.viewingPR = PRRef(url: url, repo: "acme/app", number: 412, workspaceId: store.selectedWorkspace?.id ?? "wA", orchestratorId: "wA:t1")
                let name = "\(tab.rawValue)-\(dark ? "dark" : "light")"
                let view = RootView().environment(store).environment(layout)
                if !shoot(view, dark: dark, size: size, to: out.appending(path: "\(name).png"), needsWeb: tab == .files) { ok = false }
                print(name)
            }
        }
        // The viewer alone with a review in progress: two pending line comments, Request changes, Send to Session off.
        PRViewerFixtures.startTab = .files
        let ref = PRRef(url: "https://github.com/acme/app/pull/412", repo: "acme/app", number: 412, workspaceId: "wA", orchestratorId: "wA:t1")
        let store = AppStore(demo: true, prefs: UserDefaults(suiteName: "PRViewerSnapshot")!)
        DemoData.load(into: store)
        let model = PRViewerModel(ref: ref, api: store.api, demo: true, detail: PRViewerFixtures.detail())
        model.tab = .files
        model.pending = [PrLineComment(path: "src/alerts.ts", line: 12, side: "RIGHT", startLine: nil, startSide: nil, body: "Add a test for the `low` branch."),
                         PrLineComment(path: "Sources/App/AlertRow.swift", line: 8, side: "RIGHT", startLine: 7, startSide: "RIGHT", body: "Use a Label here.")]
        model.reviewEvent = .requestChanges
        model.reviewBody = "Two small things, then it's good to go."
        model.sendToSession = false
        model.notice = "Comment posted and sent to Price alerts"
        if !shoot(PullRequestViewer(model: model).environment(store), dark: false, size: NSSize(width: 1180, height: 820),
                  to: out.appending(path: "review-pending-light.png"), needsWeb: true) { ok = false }
        print("review-pending-light")
        if !PRViewerFixShots.render(to: out) { ok = false }
        return ok
    }

    private static func settle(_ seconds: TimeInterval) {
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
    }

    private static func findWebView(_ v: NSView) -> WKWebView? {
        if let w = v as? WKWebView { return w }
        for s in v.subviews { if let w = findWebView(s) { return w } }
        return nil
    }

    static func shoot<V: View>(_ view: V, dark: Bool, size: NSSize, to file: URL, needsWeb: Bool) -> Bool {
        let root = view.environment(\.colorScheme, dark ? .dark : .light).environment(\.renderingSnapshot, true).frame(width: size.width, height: size.height)
        let host = NSHostingView(rootView: root)
        let window = NSWindow(contentRect: NSRect(origin: NSPoint(x: -30000, y: -30000), size: size), styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        window.contentView = host
        window.orderFront(nil)
        window.setFrameOrigin(NSPoint(x: -30000, y: -30000))
        defer { window.orderOut(nil); window.contentView = nil; window.close() }
        settle(needsWeb ? 7 : 2.5)
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return false }
        host.cacheDisplay(in: host.bounds, to: rep)
        var drewWeb = false
        if let web = findWebView(host), web.window != nil, !web.isHidden, web.bounds.width > 0 {
            var r = web.convert(web.bounds, to: host)
            if host.isFlipped { r.origin.y = host.bounds.height - r.maxY }
            var image: NSImage?
            var done = false
            web.takeSnapshot(with: nil) { i, e in
                image = i
                if let e { print("web snapshot error: \(e.localizedDescription)") }
                done = true
            }
            let deadline = Date().addingTimeInterval(10)
            while !done && Date() < deadline { settle(0.05) }
            if let image, let cg = image.cgImage(forProposedRect: nil, context: nil, hints: nil), let ctx = NSGraphicsContext(bitmapImageRep: rep) {
                ctx.cgContext.draw(cg, in: r)
                drewWeb = true
            }
            var stats: Any?
            var statsDone = false
            web.evaluateJavaScript("window.prDiff ? JSON.stringify(window.prDiff.stats()) : 'no prDiff'") { v, e in
                stats = v ?? e?.localizedDescription
                statsDone = true
            }
            let d2 = Date().addingTimeInterval(5)
            while !statsDone && Date() < d2 { settle(0.05) }
            print("\(file.lastPathComponent): web stats \(stats.map { "\($0)" } ?? "none")")
        }
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        if needsWeb && !drewWeb { print("\(file.lastPathComponent): the web view didn't draw"); return false }
        return true
    }
}
