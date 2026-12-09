import XCTest
@testable import Shephrd

/// The Supervisor's wire shapes (`packages/shared/src/supervisor.ts`). The JSON is the fixture
/// `server/src/supervisor-wire.test.ts` types against `SupervisorResponse`.
final class SupervisorDecodingTests: XCTestCase {
    private func decode<T: Decodable>(_ t: T.Type, _ json: String) throws -> T {
        try JSONDecoder().decode(t, from: Data(json.utf8))
    }

    func testResponseDecodes() throws {
        let json = #"""
        {"agent": {"workspaceId": "supervisor", "harness": "claude", "sessionId": "s1", "status": "idle", "approval": null, "queued": 0, "queue": [], "error": null, "lastActivityAt": 1},
         "paneId": "agent:supervisor",
         "content": {"mode": "transcript", "sessionId": "s1", "messages": [], "page": {"cursor": null, "hasMore": false}},
         "state": {"turnsToday": 3, "dayStartedAt": 1000, "unanswered": {"w1": 1}, "lastTurnAt": 2000},
         "settings": {"mode": "read-only", "caps": {"perTurn": 5, "perWorkspacePerHour": 6, "unansweredPerWorkspace": 1, "turnsPerDay": 60}}}
        """#
        let r = try decode(SupervisorResponse.self, json)
        XCTAssertEqual(r.agent.workspaceId, Supervisor.id)
        XCTAssertEqual(r.paneId, Supervisor.paneId)
        XCTAssertEqual(r.state.unanswered["w1"], 1)
        XCTAssertEqual(r.settings.mode, .readOnly)
        XCTAssertEqual(r.settings.caps, SupervisorSettings.defaults.caps)
        XCTAssertEqual(r.page, TranscriptPage(cursor: nil, hasMore: false))
        guard case .transcript(let sid, _)? = r.content else { return XCTFail("transcript") }
        XCTAssertEqual(sid, "s1")
    }

    func testUnknownModeDoesNotThrow() throws {
        let s = try decode(SupervisorSettings.self, #"{"mode": "paused", "caps": {"perTurn": 1, "perWorkspacePerHour": 1, "unansweredPerWorkspace": 1, "turnsPerDay": 1}}"#)
        XCTAssertEqual(s.mode, .unknown)
    }

    func testSupervisorEventDecodes() throws {
        let json = #"{"type": "supervisor", "agent": {"workspaceId": "supervisor", "sessionId": null, "status": "working"}, "state": {"turnsToday": 0, "dayStartedAt": 0, "unanswered": {}, "lastTurnAt": null}}"#
        guard case .supervisor(let a, let st) = try decode(ServerEvent.self, json) else { return XCTFail("supervisor event") }
        XCTAssertEqual(a.status, .working)
        XCTAssertNil(st.lastTurnAt)
    }

    func testChatNoticeSupervisorAndUnknownKinds() throws {
        let n = try decode(ChatNotice.self, #"{"kind": "supervisor", "summary": "s", "body": "b"}"#)
        XCTAssertEqual(n.kind, .supervisor)
        XCTAssertEqual(try decode(ChatNotice.self, #"{"kind": "from-the-future", "summary": "s", "body": "b"}"#).kind, .unknown)
    }

    func testPhoneSettingsSupervisorWrites() throws {
        let base = #""agents": {"orchestrator": "claude", "worker": "codex"}, "agentKinds": ["claude"], "orchestrator": {"harness": "claude", "driver": "sdk", "harnesses": ["claude"], "model": null, "endpoint": {"provider": "Anthropic", "model": null, "tokenSet": false, "modelPinned": false}, "eve": {"defaultModel": "m", "provider": "p", "keySet": false}}, "sandbox": null"#
        XCTAssertEqual(try decode(PhoneSettings.self, "{" + base + #", "supervisorWrites": false}"#).supervisorWrites, false)
        XCTAssertNil(try decode(PhoneSettings.self, "{" + base + "}").supervisorWrites)
    }

    func testSupervisorSettingsPhoneWritesDefaultsToTrue() throws {
        let caps = #""caps": {"perTurn": 5, "perWorkspacePerHour": 6, "unansweredPerWorkspace": 1, "turnsPerDay": 60}"#
        XCTAssertEqual(try decode(SupervisorSettings.self, "{\"mode\": \"on\", " + caps + #", "phoneWrites": false}"#).phoneWrites, false)
        XCTAssertEqual(try decode(SupervisorSettings.self, "{\"mode\": \"read-only\", " + caps + "}").phoneWrites, true)
    }
}
