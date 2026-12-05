import XCTest
@testable import Shephrd

/// The harness mark's data (`Agent.harness`, `Orchestrator.harness`, `WorkspaceAgentState.harness`): decoded when the
/// server sends it, falling back to herdr's kind from an older server, and never a known harness for one we don't list.
/// `Wire.swift` and `HarnessMark.swift` are shared with the iPhone app, so this covers both.
final class HarnessDecodingTests: XCTestCase {
    private func agent(_ fields: String) throws -> Agent {
        let json = #"{"paneId": "p1", "name": "Fix decode", "status": "idle", "# + fields + "}"
        return try JSONDecoder().decode(Agent.self, from: Data(json.utf8))
    }

    func testHarnessBeatsAnUndetectedKind() throws {
        let a = try agent(#""kind": "unknown", "harness": "devin""#)
        XCTAssertEqual(a.harnessId, "devin")
        XCTAssertEqual(Harness(id: a.harnessId), .devin)
    }

    func testOlderServerFallsBackToKind() throws {
        XCTAssertEqual(try agent(#""kind": "codex""#).harnessId, "codex")
        XCTAssertEqual(try agent(#""kind": "unknown""#).harnessId, AgentKind.unknown)
    }

    func testUnlistedOrUnknownHarnessIsNeutral() {
        XCTAssertNil(Harness(id: "gemini"))
        XCTAssertNil(Harness(id: AgentKind.unknown))
        XCTAssertNil(Harness(id: nil))
        XCTAssertEqual(Harness.label("gemini"), "gemini")
        XCTAssertEqual(Harness.label(AgentKind.unknown), "Unknown harness")
        XCTAssertEqual(Harness.label("claude"), "Claude Code")
        XCTAssertEqual(Harness(id: " Claude "), .claude)
    }

    func testWorkspaceAgentHarnessDecodesAndIsOptional() throws {
        let with = #"{"workspaceId": "w1", "harness": "eve", "sessionId": null, "status": "idle"}"#
        XCTAssertEqual(try JSONDecoder().decode(WorkspaceAgentState.self, from: Data(with.utf8)).harness, "eve")
        let without = #"{"workspaceId": "w1", "sessionId": null, "status": "idle"}"#
        XCTAssertNil(try JSONDecoder().decode(WorkspaceAgentState.self, from: Data(without.utf8)).harness)
    }

    func testSpawnedAgentHarness() throws {
        let json = #"{"paneId": "p2", "kind": "unknown", "harness": "opencode", "role": "task", "status": "working"}"#
        XCTAssertEqual(try JSONDecoder().decode(SpawnedAgent.self, from: Data(json.utf8)).harnessId, "opencode")
    }
}
