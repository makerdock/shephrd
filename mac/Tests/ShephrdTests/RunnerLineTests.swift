import XCTest
@testable import Shephrd

/// The runner line on a Session row (`RunnerLine`) and the fixed codes (`RunnerCodes`, generated from
/// packages/shared/src/runner-policy.ts): break-ui cases are a long reason, a missing runner, a code from a newer server.
final class RunnerLineTests: XCTestCase {
    func testFullTextJoinsRunnerCodeAndReason() {
        XCTAssertEqual(RunnerLine.full(runner: "cloud", code: "default", reason: "Instabox is the default"), "☁︎ Instabox · Instabox first — Instabox is the default")
        XCTAssertEqual(RunnerLine.full(runner: "local", code: "instabox-at-capacity", reason: "Instabox at capacity"), "This Mac · Instabox at capacity — Instabox at capacity")
    }

    func testMissingRunnerCodeAndReasonDrawNothing() {
        XCTAssertNil(RunnerLine.full(runner: nil, code: nil, reason: nil))
        XCTAssertNil(RunnerLine.full(runner: nil, code: "nope", reason: "  "))
    }

    func testReasonAloneAndRunnerAloneStillShow() {
        XCTAssertEqual(RunnerLine.full(runner: nil, code: nil, reason: "needs this machine"), "needs this machine")
        XCTAssertEqual(RunnerLine.full(runner: "local", code: nil, reason: nil), "This Mac")
    }

    func testUnknownCodeFromANewerServerIsDroppedNotShown() {
        XCTAssertEqual(RunnerLine.full(runner: "cloud", code: "from-the-future", reason: "why"), "☁︎ Instabox — why")
    }

    func testLongReasonKeepsTheWholeTextForHover() {
        let long = String(repeating: "very long reason ", count: 40)
        let full = RunnerLine.full(runner: "local", code: "local-only-secret", reason: long)
        XCTAssertTrue(full?.hasPrefix("This Mac · Local-only secret — very long reason") == true)
        XCTAssertTrue(full?.count ?? 0 > 600)
    }

    func testEveryServerCodeHasALabel() {
        for code in ["local-only-secret", "instabox-unavailable", "instabox-at-capacity", "user-asked", "default", "pinned", "box-blocked", "rerouted"] {
            XCTAssertNotNil(RunnerCodes.labels[code], code)
        }
    }

    func testPlacementOfALocalProjectDecodes() throws {
        let p = try JSONDecoder().decode(RunnerPlacement.self, from: Data(#"{"runnerReason":"Instabox at capacity","runnerCode":"instabox-at-capacity","runnerBy":"server-fallback"}"#.utf8))
        XCTAssertEqual(p.runnerCode, "instabox-at-capacity")
        XCTAssertNil(try JSONDecoder().decode(RunnerPlacement.self, from: Data("{}".utf8)).runnerReason)
    }

    func testExecutionInfoAndSessionInfoDecodeTheCodeAndOlderJSONStillDecodes() throws {
        let e = try JSONDecoder().decode(ExecutionInfo.self, from: Data(#"{"runner":"local","box":null,"reason":"Instabox at capacity","code":"instabox-at-capacity"}"#.utf8))
        XCTAssertEqual(e.code, "instabox-at-capacity")
        let old = try JSONDecoder().decode(ExecutionInfo.self, from: Data(#"{"runner":"local","box":null}"#.utf8))
        XCTAssertNil(old.code)
        let s = try JSONDecoder().decode(SessionInfo.self, from: Data(#"{"runnerReason":"r","runnerCode":"default"}"#.utf8))
        XCTAssertEqual(s.runnerCode, "default")
        XCTAssertNil(try JSONDecoder().decode(SessionInfo.self, from: Data("{}".utf8)).runnerCode)
    }
}
