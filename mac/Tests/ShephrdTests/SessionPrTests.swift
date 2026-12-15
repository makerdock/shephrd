import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

final class SessionPrTests: XCTestCase {
    private func decode(_ json: String) throws -> WorkspacePrs {
        try JSONDecoder().decode(WorkspacePrs.self, from: Data(json.utf8))
    }

    func testDecodesTheServersList() throws {
        let r = try decode("""
        {"workspaceId":"w1","prs":[
          {"url":"https://github.com/a/b/pull/7","number":7,"repo":"a/b","title":"feat: x","state":"open","checks":"passing","ready":true,"blocker":null,
           "additions":3,"deletions":1,"session":{"orchestratorId":"t1","name":"S","requestId":null},"worker":null,"mergedAt":null,"updatedAt":5},
          {"url":"https://github.com/a/b/pull/6","number":6,"repo":null,"title":"","state":"merged","checks":null,"ready":false,"blocker":null,
           "additions":null,"deletions":null,"session":{"orchestratorId":null,"name":"Old","requestId":"req_1"},"worker":"api","mergedAt":9,"updatedAt":null}],
         "repoPrs":[{"url":"https://github.com/a/b/pull/8","number":8,"repo":"a/b","title":"fix: y","author":"ann","state":"draft","checks":"failing","mergeable":false,
           "reviewDecision":"CHANGES_REQUESTED","ready":false,"blocker":"draft","additions":2,"deletions":0,"head":"b8","createdAt":1,"updatedAt":2},
          {"url":"https://github.com/a/b/pull/9","number":9,"repo":"a/b","title":"z","author":null,"state":"open","checks":null,"mergeable":null,
           "reviewDecision":null,"ready":true,"blocker":null,"additions":null,"deletions":null,"head":null,"createdAt":null,"updatedAt":null}]}
        """)
        XCTAssertEqual(r.prs.map(\.statusText), ["Ready to merge", "Merged"])
        XCTAssertEqual(r.prs[1].displayTitle, "github.com/a/b/pull/6")
        XCTAssertTrue(r.prs[1].isSettled)
        XCTAssertEqual(r.prs[1].worker, "api")
        // The repo's other PRs ride in the same read.
        let repo = try XCTUnwrap(r.repoPrs)
        XCTAssertEqual(repo.map(\.number), [8, 9])
        XCTAssertEqual(repo[0].asSessionPr.statusText, "Draft")
        XCTAssertEqual([repo[0].checksText, repo[0].reviewText], ["Checks failing", "Changes requested"])
        XCTAssertEqual(repo[1].asSessionPr.statusText, "Ready to merge")
        XCTAssertNil(repo[1].checksText)
    }

    func testAListFromAnOlderServerWithNoRepoRowsStillDecodes() throws {
        let r = try decode(#"{"workspaceId":"w1","prs":[]}"#)
        XCTAssertNil(r.repoPrs)
        XCTAssertNil(r.repoPrsPending)
    }

    func testRecentRowsSplitFromOpenOnesAndCarryWhenTheySettled() throws {
        let r = try decode("""
        {"workspaceId":"w1","prs":[],"repoPrsPending":false,"repoPrs":[
          {"url":"https://github.com/a/b/pull/8","number":8,"repo":"a/b","title":"o","author":null,"state":"open","checks":null,"mergeable":null,
           "reviewDecision":null,"ready":false,"blocker":null,"additions":null,"deletions":null,"head":null,"createdAt":null,"updatedAt":null},
          {"url":"https://github.com/a/b/pull/7","number":7,"repo":"a/b","title":"m","author":null,"state":"merged","checks":null,"mergeable":null,
           "reviewDecision":null,"ready":false,"blocker":null,"additions":null,"deletions":null,"head":null,"createdAt":null,"updatedAt":null,"mergedAt":5,"closedAt":5}]}
        """)
        let split = RepoPrsGroup.split(try XCTUnwrap(r.repoPrs))
        XCTAssertEqual(split.open.map(\.number), [8])
        XCTAssertEqual(split.settled.map(\.number), [7])
        XCTAssertEqual(split.settled[0].mergedAt, 5)
        XCTAssertEqual(split.settled[0].asSessionPr.mergedAt, 5)
    }

    /// A server older than `repoPrs` still gives the Sessions' own list.
    func testDecodesAnOlderServersListWithoutRepoPrs() throws {
        let r = try decode("""
        {"workspaceId":"w","prs":[{"url":"u","number":1,"repo":null,"title":"t","state":"open","checks":null,"ready":true,"blocker":null,
        "additions":null,"deletions":null,"session":{"name":"S"},"worker":null,"mergedAt":null,"updatedAt":null}]}
        """)
        XCTAssertEqual(r.prs.map(\.number), [1])
        XCTAssertNil(r.repoPrs)
    }

    func testStatusWordNamesTheBlocker() throws {
        var pr = try decode("""
        {"workspaceId":"w","prs":[{"url":"u","number":1,"repo":null,"title":"t","state":"open","checks":"failing","ready":false,"blocker":"checks failing",
        "additions":null,"deletions":null,"session":{"name":"S"},"worker":null,"mergedAt":null,"updatedAt":null}],"repoPrs":[]}
        """).prs[0]
        XCTAssertEqual(pr.statusText, "Checks failing")
        pr.state = "draft"
        XCTAssertEqual(pr.statusText, "Draft")
        pr.state = "open"; pr.blocker = nil
        XCTAssertEqual(pr.statusText, "Open")
    }
}

final class SessionPrToneTests: XCTestCase {
    private func pr(_ state: String, ready: Bool = false, blocker: String? = nil) -> SessionPr {
        SessionPr(url: "u", number: 1, repo: nil, title: "t", state: state, checks: nil, ready: ready, blocker: blocker, additions: nil, deletions: nil,
                  session: .init(orchestratorId: nil, name: "S", requestId: nil), worker: nil, mergedAt: nil, updatedAt: nil)
    }

    func testToneSeparatesWorkFromWaiting() {
        XCTAssertEqual(pr("open", ready: true).tone, .ready)
        XCTAssertEqual(pr("open", blocker: "checks failing").tone, .fix)
        XCTAssertEqual(pr("open", blocker: "conflicts").tone, .fix)
        XCTAssertEqual(pr("open", blocker: "checks running").tone, .wait)
        XCTAssertEqual(pr("open", blocker: "needs review").tone, .wait)
        XCTAssertEqual(pr("draft").tone, .draft)
        XCTAssertEqual(pr("merged").tone, .merged)
        XCTAssertEqual(pr("closed").tone, .closed)
    }

    func testEmptyTitleShowsTheLinkWithoutItsScheme() {
        var p = pr("open"); p.title = ""; p.url = "https://github.com/a/b/pull/9"
        XCTAssertEqual(p.displayTitle, "github.com/a/b/pull/9")
    }
}

/// The Mac's load path. Regression: the section carried its own `.task`s inside `if store.workspacePrs[id] != nil`, the
/// list is nil until the first read, so in the real app nothing was ever read and the section never appeared (the
/// fixtures seed the list, so they never showed it). The column now starts the read (`WorkspacePullRequestsLoader`).
@MainActor
final class SessionPrLoadTests: XCTestCase {
    private final class Reads { var seen: [(id: String, force: Bool)] = [] }

    override func tearDown() {
        TestWindow.closeAll()
        super.tearDown()
    }

    private func waitFor(_ what: String, _ ok: () -> Bool) async {
        for _ in 0..<100 where !ok() { try? await Task.sleep(for: .milliseconds(50)) }
        XCTAssertTrue(ok(), what)
    }

    /// A column holding the section, as `WorkspaceAgentView` and `ProjectView` build it, with a counted read in place of the server.
    private func column(_ store: AppStore, _ reads: Reads, orchestratorId: String? = nil, active: Bool = true, answer: [SessionPr]? = []) -> some View {
        VStack(alignment: .leading, spacing: 22) {
            Text("Needs you")
            WorkspacePullRequestsSection(workspaceId: "w1", orchestratorId: orchestratorId)
        }
        .modifier(WorkspacePullRequestsLoader(workspaceId: "w1", active: active, load: { id, force in
            reads.seen.append((id, force))
            if let answer { store.workspacePrs[id] = answer }
        }))
        .environment(store)
    }

    func testSectionDrawsNothingUntilTheFirstReadSoItCannotStartTheReadItself() {
        XCTAssertFalse(WorkspacePullRequestsSection.shows(loaded: false, sessionColumn: false, count: 0))
        XCTAssertTrue(WorkspacePullRequestsSection.shows(loaded: true, sessionColumn: false, count: 0), "a Workspace's column says what lands here")
        XCTAssertFalse(WorkspacePullRequestsSection.shows(loaded: true, sessionColumn: true, count: 0), "a Session's column stays quiet")
        XCTAssertTrue(WorkspacePullRequestsSection.shows(loaded: true, sessionColumn: true, count: 1))
        let store = AppStore(demo: true)
        let alone = NSHostingView(rootView: WorkspacePullRequestsSection(workspaceId: "w1").frame(width: 340).environment(store))
        XCTAssertEqual(alone.fittingSize.height, 0, accuracy: 0.5, "nothing is drawn before the first read")
    }

    func testTheColumnReadsTheListBeforeThereIsAnythingToShow() async {
        let store = AppStore(demo: true)
        let reads = Reads()
        XCTAssertNil(store.workspacePrs["w1"])
        _ = TestWindow.make(column(store, reads), size: NSSize(width: 340, height: 400))
        await waitFor("the read starts with no list yet") { !reads.seen.isEmpty }
        XCTAssertEqual(reads.seen.first?.id, "w1")
        XCTAssertTrue(reads.seen.contains { $0.force }, "the minute poll asks the server, not the 20 s guard")
        XCTAssertEqual(store.workspacePrs["w1"]?.count, 0)
    }

    func testASessionColumnReadsEvenThoughItHidesWhileEmpty() async {
        let store = AppStore(demo: true)
        let reads = Reads()
        _ = TestWindow.make(column(store, reads, orchestratorId: "t1"), size: NSSize(width: 340, height: 400))
        await waitFor("a hidden, empty Session section still gets its list read") { !reads.seen.isEmpty }
    }

    func testNothingIsReadWhileTheColumnDoesNotShowTheSection() async {
        let store = AppStore(demo: true)
        let reads = Reads()
        _ = TestWindow.make(column(store, reads, active: false), size: NSSize(width: 340, height: 400))
        try? await Task.sleep(for: .milliseconds(500))
        XCTAssertTrue(reads.seen.isEmpty, "a Session page whose plan lists its PRs asks for nothing")
    }
}
