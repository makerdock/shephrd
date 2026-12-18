import AppKit
import SwiftUI

/// Worst-case fixtures and the four PR-viewer fixes' screenshots (`--render-pr-viewer <dir>`, `fix*.png`): an own PR with
/// a review being written, a bot's long comment (HTML, a table, hidden JSON), a long error, a PR no Session owns.
/// Written against what both the old and the new viewer have, so one script draws the before and the after.

extension PRViewerFixtures {
    /// A Codex review comment as GitHub stores it: a hidden JSON comment, `<details>` with `<summary>`, `<br/>`,
    /// `<relative-time>`, a table with `<br/>` in a cell, and a nested `<details>`.
    static let codexComment = """
    <!-- {"commit_sha":"4f1c2b9e0d7a","review_id":"r_8821","kind":"codex-review"} -->
    ### 💡 Codex Review

    Here are some automated review suggestions for this pull request.

    **Reviewed commit:** `4f1c2b9e0d`

    <details> <summary>ℹ️ About Codex in GitHub</summary>
    <br/>

    [Your team has set up Codex to review pull requests in this repo](https://example.com/codex). Reviews are triggered when you:
    - Open a pull request for review
    - Mark a draft as ready
    - Comment "@codex review".

    If Codex has suggestions, it will comment; otherwise it will react with 👍.<br/>

    <details><summary>Nested: how it decides</summary>It reads the diff, the tests and the last run, <relative-time datetime="2026-12-16T10:00:00Z">Dec 16, 2026</relative-time>.</details>
    </details>

    | Priority | File | Finding |
    |---|---|---|
    | P1 | `src/alerts.ts` | The threshold is applied before the null check,<br/>so a signal with no price throws. |
    | P2 | `Sources/App/AlertRow.swift` | The arrow glyph is not hidden from VoiceOver, so it is read as "arrow up" before the title. |
    | P3 | `docs/alerts.md` | The renamed file keeps the old title. |
    """

    /// The detail, with `edit` applied to its JSON (it is decoded again, so the Swift mirror is checked too).
    static func variant(_ edit: (inout [String: Any]) -> Void) -> PullRequestDetail {
        let data = try! JSONEncoder().encode(detail())
        var obj = try! JSONSerialization.jsonObject(with: data) as! [String: Any]
        edit(&obj)
        return try! JSONDecoder().decode(PullRequestDetail.self, from: JSONSerialization.data(withJSONObject: obj))
    }

    static func botComment() -> PullRequestDetail { variant { $0["body"] = codexComment } }
    static func ownPR() -> PullRequestDetail { variant { $0["author"] = "you" } }
    static func noSession() -> PullRequestDetail { variant { $0["session"] = NSNull() } }

    /// A very long bot report: sixty paragraphs and a table twelve columns wide.
    static func worstCase() -> PullRequestDetail {
        // Split into typed pieces: one long `+` chain of mixed literals and closures times out the type checker in -O.
        let headings: [String] = (1...12).map { "Column \($0) heading" }
        let header: String = "| " + headings.joined(separator: " | ") + " |\n"
        let rule: String = "|" + String(repeating: "---|", count: 12) + "\n"
        let rows: [String] = (1...3).map { (r: Int) -> String in
            let cells: [String] = (1...12).map { "r\(r)c\($0) a fairly long cell of text" }
            return "| " + cells.joined(separator: " | ") + " |"
        }
        let wide: String = header + rule + rows.joined(separator: "\n")
        let paras = (1...60).map { "Finding \($0): the threshold comparison in `alertFor` is evaluated before the null check, so a signal that arrives with no price throws instead of being skipped." }.joined(separator: "\n\n")
        let body = codexComment + "\n\n" + wide + "\n\n<details><summary>Level 1</summary><details><summary>Level 2</summary><details><summary>Level 3 with a rather long summary line that has to wrap when the column is narrow</summary>deep</details></details></details>\n\n" + paras
        return variant { $0["body"] = body }
    }
}

@MainActor
enum PRViewerFixShots {
    static let longError = "GitHub didn’t take the review: Unprocessable Entity: Can not request changes on your own pull request. Pull request review thread line must be part of the diff, and the pull request review thread diff hunk can only have up to 500 lines of context. The request ID is 9C41:2A7F3:1B8E52:2D4A71:6760A1C3 and the secondary rate limit may apply to this token."

    static func render(to out: URL) -> Bool {
        var ok = true
        let ref = PRRef(url: "https://github.com/acme/app/pull/412", repo: "acme/app", number: 412, workspaceId: "wA", orchestratorId: "wA:t1")
        func shot(_ name: String, dark: Bool = false, size: NSSize = NSSize(width: 1180, height: 1500), _ detail: PullRequestDetail, _ setup: (PRViewerModel) -> Void) {
            PRViewerFixtures.startTab = .conversation
            let store = AppStore(demo: true, prefs: UserDefaults(suiteName: "PRViewerSnapshot")!)
            DemoData.load(into: store)
            let model = PRViewerModel(ref: ref, api: store.api, demo: true, detail: detail)
            setup(model)
            if !PRViewerSnapshot.shoot(PullRequestViewer(model: model).environment(store), dark: dark, size: size, to: out.appending(path: "\(name).png"), needsWeb: false) { ok = false }
            print(name)
        }
        // Fix 1: your own PR, "resolve conflict" as Request changes.
        shot("fix1-own-pr-compose", PRViewerFixtures.ownPR()) { m in
            m.reviewBody = "resolve conflict"
        }
        shot("fix1-own-pr-refused", PRViewerFixtures.ownPR()) { m in
            m.reviewBody = "resolve conflict"
            m.flash("Can not request changes on your own pull request. Your text was still sent to the Session, and is kept here to retry.", error: true)
        }
        shot("fix1-own-pr-posted", PRViewerFixtures.ownPR()) { m in
            m.flash("Posted as a comment: GitHub doesn’t allow a review on your own pull request and sent to Price alerts")
        }
        // Fix 2: the bot comment, and the worst case.
        shot("fix2-bot-comment", size: NSSize(width: 1180, height: 1100), PRViewerFixtures.botComment()) { _ in }
        shot("fix2-bot-comment-dark", dark: true, size: NSSize(width: 1180, height: 1100), PRViewerFixtures.botComment()) { _ in }
        shot("fix2-worst-case", size: NSSize(width: 900, height: 1100), PRViewerFixtures.worstCase()) { _ in }
        // Fix 3: a long error.
        shot("fix3-long-error", PRViewerFixtures.detail()) { m in m.flash(longError, error: true) }
        // Fix 4: no Session owns the PR.
        shot("fix4-no-session", PRViewerFixtures.noSession()) { _ in }
        shot("fix4-with-session", PRViewerFixtures.detail()) { _ in }
        return ok
    }
}
