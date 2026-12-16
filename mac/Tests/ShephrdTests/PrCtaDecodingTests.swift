import XCTest
@testable import Shephrd

/// The PR row actions on the wire (packages/shared `PrCta`, `PrActionResult`, `PrRefreshResult`): a list with buttons,
/// an old list without them, and a button id a newer server adds.
final class PrCtaDecodingTests: XCTestCase {
    func testRowsCarryTheirButtons() throws {
        let json = """
        {"workspaceId":"w1","prs":[
          {"url":"https://github.com/a/b/pull/7","number":7,"repo":"a/b","title":"x","state":"open","checks":"passing","ready":false,"blocker":"conflicts",
           "additions":1,"deletions":1,"session":{"orchestratorId":"t1","name":"S","requestId":null},"worker":null,"mergedAt":null,"updatedAt":5,
           "reviewDecision":"APPROVED","mergeable":false,"mergeState":"DIRTY","base":"main","headSha":"abc",
           "ctas":[{"id":"fix-conflicts","label":"Fix conflicts","primary":true},{"id":"open","label":"Open"},
                   {"id":"merge","label":"Merge","confirm":"Merge #7 into main?","disabled":"It can't be merged yet: conflicts."},
                   {"id":"teleport","label":"From the future"},{"id":"open-github","label":"Open on GitHub"}],
           "sweep":{"text":"Fixing: S asked 12m ago","tone":"working","at":9}}],
         "repoPrs":[{"url":"https://github.com/a/b/pull/8","number":8,"repo":"a/b","title":"y","author":"ann","state":"draft","checks":null,"mergeable":true,
           "reviewDecision":null,"ready":false,"blocker":"draft","additions":2,"deletions":0,"head":"b8","createdAt":1,"updatedAt":2,
           "mergeState":"DRAFT","base":"main","headSha":"def","ctas":[{"id":"mark-ready","label":"Mark ready","primary":true}],"sweep":null}]}
        """
        let r = try JSONDecoder().decode(WorkspacePrs.self, from: Data(json.utf8))
        let pr = try XCTUnwrap(r.prs.first)
        XCTAssertEqual(pr.ctas?.map(\.id), [.fixConflicts, .open, .merge, .unknown, .openGithub])
        XCTAssertEqual(pr.ctas?.first?.primary, true)
        XCTAssertEqual(pr.ctas?[2].confirm, "Merge #7 into main?")
        XCTAssertNotNil(pr.ctas?[2].disabled)
        XCTAssertEqual(pr.mergeState, "DIRTY")
        XCTAssertEqual(pr.sweep?.tone, "working")
        let repo = try XCTUnwrap(r.repoPrs?.first)
        XCTAssertEqual(repo.ctas?.map(\.id), [.markReady])
        // The repo row's own fields reach the Session-row view of it.
        XCTAssertEqual(repo.asSessionPr.ctas?.map(\.id), [.markReady])
        XCTAssertEqual(repo.asSessionPr.headSha, "def")
    }

    func testAnOldServersListHasNoButtons() throws {
        let json = """
        {"workspaceId":"w1","prs":[{"url":"u","number":1,"repo":null,"title":"t","state":"open","checks":null,"ready":true,"blocker":null,
          "additions":null,"deletions":null,"session":{"orchestratorId":null,"name":"S","requestId":null},"worker":null,"mergedAt":null,"updatedAt":null}]}
        """
        let r = try JSONDecoder().decode(WorkspacePrs.self, from: Data(json.utf8))
        XCTAssertNil(r.prs[0].ctas)
        XCTAssertNil(r.prs[0].sweep)
        XCTAssertNil(r.prs[0].headSha)
    }

    func testActionAndRefreshAnswers() throws {
        let action = try JSONDecoder().decode(PrActionResult.self, from: Data("""
        {"ok":true,"action":"close","message":"Closed #491 (draft, inactive 21d). Its branch is kept.","pr":null,"sentTo":null}
        """.utf8))
        XCTAssertEqual(action.action, .close)
        XCTAssertNil(action.pr)
        let refresh = try JSONDecoder().decode(PrRefreshResult.self, from: Data(#"{"prs":{"workspaceId":"w","prs":[]},"fresh":false}"#.utf8))
        XCTAssertFalse(refresh.fresh)
        let body = String(decoding: try JSONEncoder().encode(PrActionRequest(action: .fixConflicts, expectedHeadSha: nil)), as: UTF8.self)
        XCTAssertTrue(body.contains(#""action":"fix-conflicts""#))
        XCTAssertTrue(PrCtaId.open.isLocal && PrCtaId.openGithub.isLocal && !PrCtaId.merge.isLocal)
    }

    func testThePrReadyCheckIsABuiltin() throws {
        let b = try JSONDecoder().decode([ReminderBuiltin].self, from: Data(#"["health","pr-ready","next"]"#.utf8))
        XCTAssertEqual(b, [.health, .prReady, .unknown])
        XCTAssertEqual(ScheduleText.prReadyIntervals.first, "every 15m")
    }

    @MainActor func testEveryButtonCanBeCustomizedByName() {
        for id in PrActionBar.customizable { XCTAssertFalse(PrActionBar.name(id).isEmpty, id.rawValue) }
        XCTAssertFalse(PrActionBar.customizable.contains(.openGithub), "Open on GitHub is always in the … menu")
        XCTAssertEqual(Set(PrActionBar.customizable).count, PrActionBar.customizable.count)
    }
}
