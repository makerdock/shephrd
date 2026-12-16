import AppKit
import SwiftUI

/// `--render-pr-review-bar <dir>`: the PR viewer's review bar alone, light and dark: default, writing, busy (submitting),
/// disabled (nothing to submit), pending chip, and the worst case (a long Session name, a long summary, many pending
/// comments on an older commit) at full and at narrow width. Then exits.
@MainActor
enum PRReviewBarSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        var ok = true
        func model(event: PRViewerModel.ReviewEvent, body: String, pending: Int = 0, session: String? = nil, submitting: Bool = false) -> PRViewerModel {
            var d = PRViewerFixtures.detail()
            if let session { d.session?.name = session }
            let m = PRViewerModel(ref: PRRef(url: "https://github.com/acme/app/pull/412", repo: "acme/app", number: 412, workspaceId: "wA", orchestratorId: "wA:t1"),
                                  api: AppStore(demo: true, prefs: UserDefaults(suiteName: "PRReviewBarSnapshot")!).api, demo: true, detail: d)
            m.reviewEvent = event
            m.reviewBody = body
            m.pending = (0..<pending).map { PrLineComment(path: "src/a\($0).ts", line: $0 + 1, side: "RIGHT", startLine: nil, startSide: nil, body: "x") }
            m.submittingReview = submitting
            return m
        }
        let long = "Thanks for the rework. The retry loop in the alert sender still swallows the error when the provider returns a 429, so the Session never learns the send failed. Please surface it, add a test for the low-balance branch, and rename the helper so it says what it does. Everything else reads well."
        let shots: [(String, PRViewerModel, CGFloat)] = [
            ("1-empty-disabled", model(event: .comment, body: ""), 860),
            ("2-writing", model(event: .requestChanges, body: "Two small things, then it's good to go.", pending: 2), 860),
            ("3-approve", model(event: .approve, body: ""), 860),
            ("4-busy", model(event: .requestChanges, body: "Two small things, then it's good to go.", pending: 2, submitting: true), 860),
            ("5-worst", model(event: .requestChanges, body: long, pending: 12, session: "Rebuild the alert sender retry loop so a rate-limited provider no longer drops messages silently"), 860),
            ("6-worst-narrow", model(event: .requestChanges, body: long, pending: 12, session: "Rebuild the alert sender retry loop so a rate-limited provider no longer drops messages silently"), 560),
        ]
        for dark in [false, true] {
            for (name, m, w) in shots {
                let view = PRReviewBar(model: m).frame(width: w).background(Theme.surface)
                if !PRViewerSnapshot.shoot(view, dark: dark, size: NSSize(width: w, height: name.hasPrefix("5") || name.hasPrefix("6") ? 230 : 150),
                                           to: out.appending(path: "\(name)-\(dark ? "dark" : "light").png"), needsWeb: false) { ok = false }
                print(name, dark ? "dark" : "light")
            }
        }
        exit(ok ? 0 : 1)
    }
}
