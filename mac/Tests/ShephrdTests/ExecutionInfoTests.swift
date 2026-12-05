import XCTest
@testable import Shephrd

/// `Orchestrator.execution` (server `cloud/execution.ts`): where a Session and its Workers run, drawn beside the harness mark.
final class ExecutionInfoTests: XCTestCase {
    private let json = """
    {"runner":"local","box":null,
     "workers":{"cloud":2,"local":1,"boxes":["box-a","box-b"]},
     "localReason":"Swift/Xcode work needs NoMac, whose key is only on this machine",
     "nomac":{"signedIn":true,"active":true,"machine":"mac_1","inBoxes":false}}
    """

    func testDecodesAndSummarises() throws {
        let e = try JSONDecoder().decode(ExecutionInfo.self, from: Data(json.utf8))
        XCTAssertEqual(e.compact, "☁︎ ×2 · local ×1 · NoMac")
        XCTAssertEqual(e.summary, "Local · Workers ☁︎ ×2 · Workers local ×1 · NoMac")
        XCTAssertTrue(e.detail.contains("box-a, box-b"))
        XCTAssertTrue(e.detail.contains("Local because: Swift/Xcode work needs NoMac"))
        XCTAssertTrue(e.detail.contains("mac_1"))
    }

    func testReasonAndChosenByRoundTrip() throws {
        let withReason = #"{"runner":"local","box":null,"reason":"needs this machine: uses the Simulator","chosenBy":"workspace-agent"}"#
        let e = try JSONDecoder().decode(ExecutionInfo.self, from: Data(withReason.utf8))
        XCTAssertEqual(e.whyLine, "Why: needs this machine: uses the Simulator · Chosen by: Workspace agent")
        XCTAssertTrue(e.detail.contains("Chosen by: Workspace agent"))
        let again = try JSONDecoder().decode(ExecutionInfo.self, from: JSONEncoder().encode(e))
        XCTAssertEqual(again, e)
        // A Session from before M7 has neither: nothing extra to draw.
        let old = try JSONDecoder().decode(ExecutionInfo.self, from: Data(json.utf8))
        XCTAssertNil(old.reason)
        XCTAssertNil(old.whyLine)
        XCTAssertFalse(old.detail.contains("Why:"))
    }

    func testSessionAndWorkspaceCarryTheReasonAndThePin() throws {
        let s = try JSONDecoder().decode(SessionInfo.self, from: Data(#"{"runnerReason":"Instabox is the default","runnerBy":"global-default"}"#.utf8))
        XCTAssertEqual(s.runnerBy, "global-default")
        XCTAssertNil(try JSONDecoder().decode(SessionInfo.self, from: Data("{}".utf8)).runnerReason)
        let w = try JSONDecoder().decode(Workspace.self, from: Data(#"{"id":"wA","name":"A","runnerDefault":"local"}"#.utf8))
        XCTAssertEqual(w.runnerDefault, "local")
        XCTAssertEqual(RunnerDefaultPicker.label(w.runnerDefault), "This machine")
        XCTAssertEqual(RunnerDefaultPicker.label(nil), "Auto")
    }

    func testAnOlderServerHasNoExecutionAndNothingToDraw() throws {
        let e = try JSONDecoder().decode(ExecutionInfo.self, from: Data(#"{"runner":"cloud","box":"box-1"}"#.utf8))
        XCTAssertEqual(e.compact, "")
        XCTAssertEqual(e.summary, "☁︎ Instabox")
        XCTAssertTrue(e.detail.contains("box-1"))
    }
}
