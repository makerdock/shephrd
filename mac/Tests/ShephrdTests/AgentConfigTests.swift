import XCTest
@testable import Shephrd

/// The wire mirrors of `packages/shared/src/agent-config.ts` and the model behind the Outdated banner.
@MainActor
final class AgentConfigTests: XCTestCase {
    private func row(_ id: String, _ phase: SessionConfigPhase = .outdated, harness: String = "codex") -> SessionConfigRow {
        SessionConfigRow(id: id, workspaceId: "w", name: id, harness: harness, phase: phase, busy: false, error: nil)
    }

    func testReportDecodesAndAnUnknownPhaseIsLenient() throws {
        let json = """
        {"target":"claude","autoMoveSessions":false,"total":3,"sessions":[
          {"id":"a","workspaceId":"w","name":"A","harness":"codex","phase":"outdated","busy":true,"error":null},
          {"id":"b","workspaceId":"w","name":"B","harness":"devin","phase":"failed","busy":false,"error":"login"},
          {"id":"c","workspaceId":"w","name":"C","harness":"codex","phase":"someday","busy":false,"error":null}]}
        """
        let r = try JSONDecoder().decode(AgentConfigReport.self, from: Data(json.utf8))
        XCTAssertEqual(r.target, "claude")
        XCTAssertEqual(r.total, 3)
        XCTAssertEqual(r.sessions[2].phase, .unknown)
        XCTAssertEqual(r.movable.map(\.id), ["a", "b"], "outdated and failed can be moved; unknown cannot")
    }

    func testWorkspaceAgentConfigStateDecodesAndIsAbsentOnOlderServers() throws {
        let with = #"{"workspaceId":"w","status":"working","config":{"phase":"switching","waitingOn":"approval","stalled":true,"since":1}}"#
        let s = try JSONDecoder().decode(WorkspaceAgentState.self, from: Data(with.utf8))
        XCTAssertEqual(s.config?.phase, .switching)
        XCTAssertEqual(s.config?.waitingOn, "approval")
        XCTAssertEqual(s.config?.stalled, true)
        let without = try JSONDecoder().decode(WorkspaceAgentState.self, from: Data(#"{"workspaceId":"w","status":"idle"}"#.utf8))
        XCTAssertNil(without.config)
    }

    func testDismissHidesABannerOnlyUntilTheMoveChanges() {
        let defaults = UserDefaults(suiteName: "agent-config-\(UUID().uuidString)")!
        let model = AgentConfigModel(defaults: defaults)
        model.load(AgentConfigReport(target: "claude", autoMoveSessions: false, sessions: [row("a")], total: 1))
        XCTAssertNotNil(model.banner(for: "a"))
        model.dismiss(row("a"))
        XCTAssertNil(model.banner(for: "a"), "dismissed")
        XCTAssertNil(AgentConfigModel(defaults: defaults).banner(for: "a"), "and it stays dismissed after a relaunch (no report yet)")
        model.load(AgentConfigReport(target: "devin", autoMoveSessions: false, sessions: [row("a")], total: 1))
        XCTAssertNotNil(model.banner(for: "a"), "a different config brings it back")
        model.load(AgentConfigReport(target: "devin", autoMoveSessions: false, sessions: [row("a", .queued)], total: 1))
        XCTAssertNotNil(model.banner(for: "a"), "a move in progress is always shown")
        XCTAssertNil(model.banner(for: "nobody"))
    }
}
