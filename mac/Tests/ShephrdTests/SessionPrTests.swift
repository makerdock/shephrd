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
        XCTAssertEqual(r.prs[1].displayTitle, "https://github.com/a/b/pull/6")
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
