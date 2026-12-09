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
           "additions":null,"deletions":null,"session":{"orchestratorId":null,"name":"Old","requestId":"req_1"},"worker":"api","mergedAt":9,"updatedAt":null}]}
        """)
        XCTAssertEqual(r.prs.map(\.statusText), ["Ready to merge", "Merged"])
        XCTAssertEqual(r.prs[1].displayTitle, "github.com/a/b/pull/6")
        XCTAssertTrue(r.prs[1].isSettled)
        XCTAssertEqual(r.prs[1].worker, "api")
    }

    func testStatusWordNamesTheBlocker() throws {
        var pr = try decode("""
        {"workspaceId":"w","prs":[{"url":"u","number":1,"repo":null,"title":"t","state":"open","checks":"failing","ready":false,"blocker":"checks failing",
        "additions":null,"deletions":null,"session":{"name":"S"},"worker":null,"mergedAt":null,"updatedAt":null}]}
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
