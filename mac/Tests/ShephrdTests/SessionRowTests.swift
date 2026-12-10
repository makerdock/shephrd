import XCTest
@testable import Shephrd

/// A Session row in the Workspace agent's chat opens what its tool result names, and says why when it failed.
@MainActor
final class SessionRowTests: XCTestCase {
    private func parse(_ tool: String, _ state: ToolState, _ result: String?) -> SessionToolOutcome {
        SessionToolOutcome.parse(tool: tool, state: state, result: result)
    }

    private func parse(_ tool: String, _ result: String) -> SessionToolOutcome { parse(tool, .ok, result) }

    func testResultsReadAsOutcomes() {
        XCTAssertEqual(parse("spawn_session", .pending, nil), .pending)
        XCTAssertEqual(parse("spawn_session", #"{"orchestratorId":"w1:t67","branch":"feat/x"}"#), .opens("w1:t67"))
        XCTAssertEqual(parse("send_to_session", #"{"sent":"w1:t67","requestId":"r"}"#), .opens("w1:t67"))
        XCTAssertEqual(parse("reopen_session", #"{"tabId":"w1:t70","resumed":true}"#), .opens("w1:t70"))
        XCTAssertEqual(parse("close_session", #"{"closed":true,"closedId":"cs_1","removedWorktree":true,"kept":[]}"#), .closed("cs_1"))
        XCTAssertEqual(parse("spawn_session", #"{"queued":true,"id":"q1","position":1,"reason":"full"}"#), .queued)
        XCTAssertEqual(parse("read_session", "transcript text"), .none)
    }

    func testFailuresCarryTheirMessage() {
        XCTAssertEqual(parse("close_session", #"{"closed":false,"reason":"\"A\" has 2 uncommitted files."}"#), .failed("\"A\" has 2 uncommitted files."))
        XCTAssertEqual(parse("spawn_session", .error, "10 cloud boxes are already running"), .failed("10 cloud boxes are already running"))
        XCTAssertEqual(parse("send_to_session", "No Session \"x\". Call list_sessions."), .failed("No Session \"x\". Call list_sessions."))
        XCTAssertEqual(parse("spawn_session", .error, nil), .failed("The call failed."))
    }

    func testClickSelectsTheSessionsTab() throws {
        let store = AppStore(demo: true)
        let ws = try XCTUnwrap(store.workspaces.first { $0.orchestrators.count > 1 })
        let target = ws.orchestrators[1].id
        store.selectedWorkspaceId = nil
        let action = try XCTUnwrap(store.sessionRowAction(.opens(target)))
        XCTAssertEqual(action, .tab(target))
        store.perform(action)
        XCTAssertEqual(store.selectedWorkspaceId, ws.id)
        XCTAssertEqual(store.tabByWorkspace[ws.id], .project(target))
    }

    func testNothingToOpenIsNotClickable() {
        let store = AppStore(demo: true)
        XCTAssertNil(store.sessionRowAction(.pending))
        XCTAssertNil(store.sessionRowAction(.failed("refused")))
        XCTAssertNil(store.sessionRowAction(.opens("w9:t99")))
        XCTAssertNil(store.sessionRowAction(.closed("cs_missing")))
    }

    func testQueuedRowShowsTheQueue() throws {
        let store = AppStore(demo: true)
        let action = try XCTUnwrap(store.sessionRowAction(.queued))
        XCTAssertFalse(store.showLoadDetails)
        store.perform(action)
        XCTAssertTrue(store.showLoadDetails)
    }

    func testLabelsAndLongErrors() {
        XCTAssertEqual(SessionChip.accessibilityLabel(.tab("w1:t1"), title: "Prompt step"), "Open Session Prompt step")
        XCTAssertFalse(SessionChip.errorIsLong("has 2 uncommitted files"))
        XCTAssertTrue(SessionChip.errorIsLong(SessionRowSnapshot.longError))
    }
}
