import AppKit
import SwiftUI
import WebKit
import XCTest
@testable import Shephrd

/// The PR viewer is a pane over the page area (`RootView`), like the artifact reader: it covers the page and the side
/// chat, leaves the sidebar and tab strip, and picking another page closes it. Its diff page (@pierre/diffs, bundled)
/// loads offline and draws the fixture's files and threads; the page's messages and the write answers are read right.
@MainActor
final class PRViewerTests: XCTestCase {
    private let suite = "PRViewerTests"
    override func tearDown() { TestWindow.closeAll(); UserDefaults().removePersistentDomain(forName: suite) }

    private let url = "https://github.com/acme/app/pull/412"

    private func fixture(chat: Bool) -> (AppStore, LayoutPrefs) {
        let p = UserDefaults(suiteName: suite)!
        p.removePersistentDomain(forName: suite)
        let store = AppStore(demo: true, prefs: p)
        DemoData.load(into: store)
        store.connection = .demo
        store.showOverview = false
        store.select(tab: .workspaceAgent)
        let layout = LayoutPrefs(defaults: p)
        layout.sideChatOpen = chat
        return (store, layout)
    }

    private func settle(_ w: NSWindow, _ s: TimeInterval = 0.4) {
        RunLoop.main.run(until: Date().addingTimeInterval(s))
        w.contentView?.layoutSubtreeIfNeeded()
    }

    // MARK: The pane

    func testViewerCoversThePageAndLeavesThePreferenceAlone() {
        let (store, layout) = fixture(chat: true)
        let window = TestWindow.make(RootView().environment(store).environment(layout), size: NSSize(width: 1100, height: 700))
        settle(window)
        store.showPR(url: url, workspaceId: store.selectedWorkspace?.id, orchestratorId: nil)
        settle(window)
        XCTAssertEqual(store.viewingPR?.number, 412)
        XCTAssertTrue(store.readerOpen)
        XCTAssertTrue(layout.sideChatOpen, "the preference is untouched, so the side chat is back on close")
        store.viewingPR = nil
        settle(window)
        XCTAssertFalse(store.readerOpen)
        XCTAssertTrue(layout.sideChatOpen)
    }

    func testPickingAnotherPageClosesTheViewer() {
        let (store, layout) = fixture(chat: false)
        let window = TestWindow.make(RootView().environment(store).environment(layout), size: NSSize(width: 1100, height: 700))
        settle(window)
        store.showPR(url: url, workspaceId: nil, orchestratorId: nil)
        settle(window)
        XCTAssertNotNil(store.viewingPR, "opening from the page does not change the route")
        store.showOverview = true
        settle(window)
        XCTAssertNil(store.viewingPR)
    }

    func testOpeningAPRClosesTheArtifactReader() {
        let (store, _) = fixture(chat: false)
        store.viewingArtifact = Artifact(id: "art-a1b2c3d4e5f6", workspaceId: "wA", orchestratorId: nil, ownerName: "Workspace agent", title: "Plan",
                                         kind: .plan, format: .html, summary: nil, files: 1, bytes: 1, version: 1, createdAt: 0, updatedAt: 0,
                                         path: "/api/artifacts/art-a1b2c3d4e5f6/")
        store.showPR(url: url + "/files", workspaceId: "wA", orchestratorId: "wA:t1")
        XCTAssertNil(store.viewingArtifact)
        XCTAssertEqual(store.viewingPR?.repo, "acme/app")
        XCTAssertEqual(store.viewingPR?.workspaceId, "wA")
        XCTAssertEqual(store.viewingPR?.orchestratorId, "wA:t1")
    }

    func testAPRLinkInChatOpensTheViewer() {
        let (store, _) = fixture(chat: false)
        XCTAssertTrue(store.open(URL(string: url)!))
        XCTAssertEqual(store.viewingPR?.number, 412, "a GitHub PR link opens in the viewer, not the browser")
    }

    func testOnlyTheTabsPresenceChangingKeepsThePage() {
        XCTAssertTrue(ShellRoute.samePage("wA/closed:cs_1", "wA/closed:cs_1?"), "the viewer's write reopened the Session")
        XCTAssertTrue(ShellRoute.samePage("wA/project:t1?", "wA/project:t1"))
        XCTAssertFalse(ShellRoute.samePage("wA/project:t1", "wA/project:t2"))
        XCTAssertFalse(ShellRoute.samePage("wA/agent", "overview"))
    }

    func testTheUnsentReviewOutlivesTheViewerAndKeepsItsCommit() {
        var d = PRViewerFixtures.detail()
        let ref = PRRef(url: url, repo: "acme/app", number: 412, workspaceId: "wA", orchestratorId: nil)
        var saved: PRReviewDraft?
        let m = PRViewerModel(ref: ref, api: APIClient(), demo: true, detail: d)
        m.onDraftChange = { saved = $0 }
        let first = d.headSha
        m.pending = [PrLineComment(path: "a", line: 120, side: "RIGHT", startLine: nil, startSide: nil, body: "x")]
        m.reviewBody = "Summary"
        XCTAssertEqual(saved?.pending.count, 1)
        XCTAssertEqual(saved?.commitId, first)
        XCTAssertTrue(m.hasUnsent)
        // The branch moves on: the review still goes to the commit the comments were written against.
        d.headSha = String(repeating: "b", count: 40)
        m.detail = d
        XCTAssertTrue(m.pendingOnOlderHead)
        XCTAssertEqual(m.reviewCommit, first)

        let again = PRViewerModel(ref: ref, api: APIClient(), demo: true, detail: d)
        again.restore(saved)
        XCTAssertEqual(again.pending.count, 1)
        XCTAssertEqual(again.reviewBody, "Summary")
        XCTAssertEqual(again.reviewCommit, first)
        again.onDraftChange = { saved = $0 }
        again.discardDraft()
        XCTAssertNil(saved, "discarding leaves nothing kept")
        XCTAssertEqual(again.reviewCommit, d.headSha)
    }

    // MARK: Pure pieces

    func testParsesPRLinks() {
        XCTAssertEqual(PRRef.parse("https://github.com/acme/app/pull/412")?.repo, "acme/app")
        XCTAssertEqual(PRRef.parse("https://github.com/acme/app/pull/412/files#diff-1")?.number, 412)
        XCTAssertNil(PRRef.parse("https://github.com/acme/app/issues/412"))
        XCTAssertNil(PRRef.parse("https://example.com/acme/app/pull/412"))
        XCTAssertNil(PRRef.parse("https://github.com/acme/app/pull/x"))
    }

    private func p(_ d: [String: Any]) -> PRDiffMessage? { PRDiffMessage.parse(d) }

    func testReadsThePagesMessages() {
        let c = p(["type": "comment", "key": "k", "path": "a.ts", "line": 12, "side": "LEFT", "startLine": 10, "startSide": "LEFT",
                                     "body": "hi", "mode": "review"])
        XCTAssertEqual(c, .comment(key: "k", comment: PrLineComment(path: "a.ts", line: 12, side: "LEFT", startLine: 10, startSide: "LEFT", body: "hi"), mode: "review"))
        let single = p(["type": "comment", "key": "k", "path": "a.ts", "line": 3, "side": "RIGHT", "startLine": NSNull(), "body": "x", "mode": "single"])
        XCTAssertEqual(single, .comment(key: "k", comment: PrLineComment(path: "a.ts", line: 3, side: "RIGHT", startLine: nil, startSide: nil, body: "x"), mode: "single"))
        XCTAssertNil(p(["type": "comment", "key": "k", "path": "a.ts", "line": 3, "body": "   "]), "an empty comment is dropped")
        XCTAssertEqual(p(["type": "reply", "threadId": "T", "commentId": 7, "body": "ok"]), .reply(threadId: "T", commentId: 7, body: "ok"))
        XCTAssertEqual(p(["type": "resolve", "threadId": "T", "resolve": false]), .resolve(threadId: "T", resolve: false))
        XCTAssertNil(p(["type": "open", "url": "file:///etc/passwd"]), "only web links open")
        XCTAssertEqual(p(["type": "diffStyle", "style": "unified"]), .diffStyle("unified"))
        XCTAssertNil(PRDiffMessage.parse("nope"))
    }

    func testSaysWhereAWriteWent() {
        let s = PRViewerModel.deliveryText(PrDelivery(to: "session", orchestratorId: "o", reopened: false, error: nil), posted: "Comment posted", sessionName: "Price alerts")
        XCTAssertEqual(s.0, "Comment posted and sent to Price alerts")
        let r = PRViewerModel.deliveryText(PrDelivery(to: "session", orchestratorId: "o", reopened: true, error: nil), posted: "Approved", sessionName: "Billing")
        XCTAssertEqual(r.0, "Approved. Reopened Billing and sent it")
        let f = PRViewerModel.deliveryText(PrDelivery(to: nil, orchestratorId: nil, reopened: false, error: "tab gone"), posted: "Reply posted", sessionName: nil)
        XCTAssertTrue(f.1)
        XCTAssertTrue(f.0.contains("tab gone"))
        XCTAssertEqual(PRViewerModel.deliveryText(nil, posted: "Comment posted", sessionName: "X").0, "Comment posted")
    }

    // MARK: Own PR, text kept, no Session

    private func model(_ detail: PullRequestDetail) -> PRViewerModel {
        let store = AppStore(demo: true, prefs: UserDefaults(suiteName: suite)!)
        return PRViewerModel(ref: PRRef(url: url, repo: "acme/app", number: 412, workspaceId: "wA", orchestratorId: nil), api: store.api, demo: true, detail: detail)
    }

    func testYourOwnPRIsKnownByLoginIgnoringCase() {
        XCTAssertFalse(model(PRViewerFixtures.detail()).isOwnPR)
        XCTAssertTrue(model(PRViewerFixtures.variant { $0["author"] = "YOU" }).isOwnPR)
        XCTAssertFalse(model(PRViewerFixtures.variant { $0["viewer"] = NSNull() }).isOwnPR, "no login: the server's 422 fallback decides")
    }

    func testApprovingYourOwnPRNeedsANote() {
        let m = model(PRViewerFixtures.ownPR())
        XCTAssertEqual(m.reviewEvent, .comment)
        XCTAssertFalse(m.canSubmitReview, "nothing to post as a comment yet")
        m.reviewBody = "ship it"
        XCTAssertTrue(m.canSubmitReview)
        XCTAssertTrue(model(PRViewerFixtures.detail()).canSubmitReview, "someone else's PR: a plain approval is fine")
    }

    func testAFailedWriteKeepsTheTextAndTheErrorStays() async {
        let m = model(PRViewerFixtures.ownPR())
        m.reviewBody = "resolve conflict"
        m.pending = [PrLineComment(path: "a.ts", line: 1, side: "RIGHT", startLine: nil, startSide: nil, body: "x")]
        m.flash("GitHub didn’t take the review", error: true)
        try? await Task.sleep(for: .milliseconds(200))
        XCTAssertEqual(m.reviewBody, "resolve conflict")
        XCTAssertEqual(m.pending.count, 1)
        XCTAssertEqual(m.notice, "GitHub didn’t take the review", "an error is not on a timer")
        m.dismissNotice()
        XCTAssertNil(m.notice)
    }

    func testTheSendNoteComesFromTheServersSessionLink() {
        let withSession = model(PRViewerFixtures.detail())
        XCTAssertTrue(withSession.hasSession)
        XCTAssertEqual(withSession.sendNote, "Also sent to Price alerts")
        withSession.sendToSession = false
        XCTAssertEqual(withSession.sendNote, "GitHub only")
        let none = model(PRViewerFixtures.noSession())
        XCTAssertFalse(none.hasSession)
        XCTAssertEqual(none.sendNote, "No Session owns this PR: also sent to the Workspace agent, who can start one")
        XCTAssertFalse(none.sendNote.contains("Also sent to the PR"))
        none.sendToSession = false
        XCTAssertEqual(none.sendNote, "GitHub only")
        XCTAssertTrue(none.startSessionPrompt.contains(url))
    }

    func testPostedAsDecodesAndAnOlderServerHasNone() throws {
        let new = try JSONDecoder().decode(PrWriteResult<PrIssueComment>.self, from: Data(#"{"posted":{"id":"1","databaseId":1,"author":"a","avatarUrl":null,"body":"b","createdAt":1,"url":null},"delivered":null,"postedAs":"comment"}"#.utf8))
        XCTAssertEqual(new.postedAs, "comment")
        let old = try JSONDecoder().decode(PrWriteResult<PrIssueComment>.self, from: Data(#"{"posted":{"id":"1","databaseId":1,"author":"a","avatarUrl":null,"body":"b","createdAt":1,"url":null},"delivered":null}"#.utf8))
        XCTAssertNil(old.postedAs)
    }

    func testFixtureTimelineAndRules() {
        let d = PRViewerFixtures.detail()
        XCTAssertEqual(d.files.count, 5)
        XCTAssertEqual(d.threads.filter(\.isResolved).count, 1)
        let items = PRConversationView.items(d)
        // Two comments, two reviews (the empty "commented" one is only its threads' container), three threads.
        XCTAssertEqual(items.count, 7)
        XCTAssertFalse(items.contains { if case .review(let r) = $0 { return r.id == "r1" }; return false })
        XCTAssertEqual(items.map(\.at), items.map(\.at).sorted(), "oldest first")

        let ref = PRRef(url: url, repo: "acme/app", number: 412, workspaceId: "wA", orchestratorId: nil)
        let m = PRViewerModel(ref: ref, api: APIClient(), demo: true, detail: d)
        XCTAssertTrue(m.canMerge)
        // The one review button: empty (or whitespace) approves, any text requests changes, line comments go with either.
        XCTAssertFalse(m.isOwnPR)
        XCTAssertEqual(m.reviewEvent, .approve)
        XCTAssertTrue(m.canSubmitReview, "an empty approval can go")
        m.reviewBody = "  \n "
        XCTAssertEqual(m.reviewEvent, .approve, "whitespace isn't a summary")
        m.reviewBody = "Rename the helper."
        XCTAssertEqual(m.reviewEvent, .requestChanges)
        XCTAssertTrue(m.canSubmitReview)
        m.reviewBody = ""
        XCTAssertEqual(m.reviewEvent, .approve, "clearing the text goes back to Approve")
        m.pending = [PrLineComment(path: "a", line: 1, side: "RIGHT", startLine: nil, startSide: nil, body: "x")]
        XCTAssertEqual(m.reviewEvent, .approve, "line comments ride along with the approval")
        m.pending = []
        // Your own PR: GitHub takes no verdict, so it is a comment, and an empty one has nothing to post.
        var own = d
        own.author = own.viewer?.uppercased()
        let o = PRViewerModel(ref: ref, api: APIClient(), demo: true, detail: own)
        XCTAssertTrue(o.isOwnPR, "the author is the gh login, case ignored")
        XCTAssertEqual(o.reviewEvent, .comment)
        XCTAssertFalse(o.canSubmitReview)
        o.reviewBody = "Rebased."
        XCTAssertEqual(o.reviewEvent, .comment)
        XCTAssertTrue(o.canSubmitReview)
        o.reviewBody = ""
        o.pending = [PrLineComment(path: "a", line: 1, side: "RIGHT", startLine: nil, startSide: nil, body: "x")]
        XCTAssertTrue(o.canSubmitReview, "line comments alone can go as a comment review")
        var draft = d
        draft.draft = true
        XCTAssertFalse(PRViewerModel(ref: ref, api: APIClient(), demo: true, detail: draft).canMerge)
        var conflict = d
        conflict.mergeable = false
        XCTAssertFalse(PRViewerModel(ref: ref, api: APIClient(), demo: true, detail: conflict).canMerge)
    }

    // MARK: The diff page

    /// The bundled page loads offline (its scheme, its CSP), says ready, and draws the fixture: five files, the binary and
    /// too-large ones as rows, the open and the resolved thread on their lines and the outdated one above its file.
    func testDiffPageDrawsTheFixture() async throws {
        XCTAssertNotNil(PRDiffResources.directory, "Resources/PRDiff is in the build")
        let ref = PRRef(url: url, repo: "acme/app", number: 412, workspaceId: "wA", orchestratorId: nil)
        let m = PRViewerModel(ref: ref, api: APIClient(), demo: true, detail: PRViewerFixtures.detail())
        let window = TestWindow.make(PRDiffWebView(webView: m.diff.webView).frame(width: 1100, height: 2400), size: NSSize(width: 1100, height: 2400))
        m.pushToDiff()
        var stats: [String: Int] = [:]
        let deadline = Date().addingTimeInterval(20)
        while Date() < deadline {
            settle(window, 0.25)
            stats = await m.diff.stats()
            if stats["files"] == 5 && (stats["rendered"] ?? 0) >= 3 && (stats["annotations"] ?? 0) >= 3 { break }
        }
        XCTAssertTrue(m.diff.ready, "the page said ready")
        XCTAssertNil(m.diff.failure)
        XCTAssertEqual(stats["files"], 5, "\(stats)")
        XCTAssertGreaterThanOrEqual(stats["rendered"] ?? 0, 3, "\(stats)")
        XCTAssertGreaterThanOrEqual(stats["annotations"] ?? 0, 3, "\(stats)")
    }

    /// Renders for review: `SNAPSHOT_DIR=… swift test --filter PRViewerTests/testRenders` (the same shots as `--render-pr-viewer`).
    func testRenders() throws {
        guard let dir = ProcessInfo.processInfo.environment["SNAPSHOT_DIR"] else { throw XCTSkip("no SNAPSHOT_DIR") }
        XCTAssertTrue(PRViewerSnapshot.render(to: URL(fileURLWithPath: dir, isDirectory: true).appending(path: "pr-viewer")))
    }
}
