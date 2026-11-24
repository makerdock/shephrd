import XCTest
@testable import Shephrd

/// An agent with no `kind` (a tab herdr is still starting) decodes as `unknown` instead of being skipped, which used to
/// show "1 event didn't decode" in the sidebar footer. `Wire.swift` is shared with the iPhone app, so this covers both.
final class AgentKindDecodingTests: XCTestCase {
    private func agentJSON(kind: String?) -> String {
        let kindField = kind.map { "\"kind\": \($0)," } ?? ""
        return """
        {"paneId": "p1", "tabId": "t1", "workspaceId": "w1", \(kindField) "name": "Fix decode", "topic": "",
         "status": "idle", "cwd": "/repo", "sessionId": null, "hasTranscript": false, "lastActivityAt": 0,
         "handle": "fix-decode"}
        """
    }

    private func decodeAgent(kind: String?) throws -> Agent {
        try JSONDecoder().decode(Agent.self, from: Data(agentJSON(kind: kind).utf8))
    }

    func testKnownKindPassesThrough() throws {
        XCTAssertEqual(try decodeAgent(kind: "\"claude\"").kind, "claude")
    }

    func testMissingNullOrBlankKindDecodesAsUnknown() throws {
        XCTAssertEqual(try decodeAgent(kind: nil).kind, AgentKind.unknown)
        XCTAssertEqual(try decodeAgent(kind: "null").kind, AgentKind.unknown)
        XCTAssertEqual(try decodeAgent(kind: "\" \"").kind, AgentKind.unknown)
        XCTAssertEqual(try decodeAgent(kind: "42").kind, AgentKind.unknown)
    }

    func testSpawnedAgentWithNoKindDecodes() throws {
        let json = #"{"paneId": "p2", "workspaceId": "w1", "role": "task", "status": "working", "topic": ""}"#
        XCTAssertEqual(try JSONDecoder().decode(SpawnedAgent.self, from: Data(json.utf8)).kind, AgentKind.unknown)
    }

    /// The live failure: a whole `state` whose starting tab's lead agent has no kind keeps that agent and records no
    /// decode issue.
    func testStateWithStartingTabKeepsTheAgent() throws {
        _ = DecodeIssues.drain()
        let state = """
        {"herdrConnected": true, "workspaces": [{"id": "w1", "name": "repo", "orchestrators": [
          {"id": "t1", "workspaceId": "w1", "name": "Fix decode", "leadPaneId": "p1", "status": "idle", "needsYou": false, "agents": [\(agentJSON(kind: nil))]}
        ]}]}
        """
        let decoded = try JSONDecoder().decode(FleetState.self, from: Data(state.utf8))
        XCTAssertEqual(decoded.workspaces.first?.orchestrators.first?.agents.map(\.kind), [AgentKind.unknown])
        XCTAssertTrue(DecodeIssues.drain().isEmpty)
    }

    func testRoundTripKeepsTheKind() throws {
        let agent = try decodeAgent(kind: "\"codex\"")
        let again = try JSONDecoder().decode(Agent.self, from: JSONEncoder().encode(agent))
        XCTAssertEqual(again.kind, "codex")
    }
}
