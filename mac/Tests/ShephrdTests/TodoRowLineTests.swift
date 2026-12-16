import XCTest
@testable import Shephrd

/// A plan todo row's second line (`TodoRowLine`): state, detail and owner; no "Unassigned".
final class TodoRowLineTests: XCTestCase {
    private func todo(_ status: TodoStatus, detail: String? = nil, assignee: String? = nil, pane: String? = nil, pr: Int? = nil) -> Todo {
        Todo(id: "T1", title: "Todo", detail: detail, status: status, tag: nil, assignee: assignee, paneId: pane, pr: pr, meta: nil)
    }

    private func worker(runner: String = "local", kind: String = "claude") -> SpawnedAgent {
        SpawnedAgent(paneId: "p1", workspaceId: "w", kind: kind, harness: kind, role: "task", status: .working, topic: nil, runner: runner, todoId: "T1")
    }

    func testAQueuedTodoNobodyOwnsSaysNothingExtra() {
        XCTAssertNil(TodoRowLine(todo: todo(.queued), waveRunning: false, worker: nil).plain)
        XCTAssertEqual(TodoRowLine(todo: todo(.queued, detail: "Waits on T0"), waveRunning: false, worker: nil).plain, "Waits on T0")
        XCTAssertEqual(TodoRowLine(todo: todo(.queued), waveRunning: true, worker: nil).plain, "Up next")
    }

    func testRunningShowsTheStateDetailAndOwner() {
        let line = TodoRowLine(todo: todo(.running, detail: "Running tests", pane: "p1"), waveRunning: true, worker: worker())
        XCTAssertEqual(line.plain, "Working · Running tests · Claude Code")
        XCTAssertFalse(line.stateIsWarning)
    }

    func testTheAssigneeWinsOverTheWorkersHarnessAndABoxSaysInstabox() {
        XCTAssertEqual(TodoRowLine(todo: todo(.running, assignee: "OpenCode"), waveRunning: false, worker: worker()).plain, "Working · OpenCode")
        XCTAssertEqual(TodoRowLine(todo: todo(.running), waveRunning: false, worker: worker(runner: "cloud")).plain, "Working · Claude Code · Instabox")
        XCTAssertEqual(TodoRowLine(todo: todo(.running), waveRunning: false, worker: worker(kind: "mystery")).plain, "Working · Worker")
    }

    func testReviewBlockedFailedAndMerged() {
        XCTAssertEqual(TodoRowLine(todo: todo(.review, pr: 412), waveRunning: false, worker: nil).plain, "In review · #412")
        let blocked = TodoRowLine(todo: todo(.blocked), waveRunning: false, worker: nil)
        XCTAssertEqual(blocked.plain, "Waiting on you")
        XCTAssertTrue(blocked.stateIsWarning)
        XCTAssertTrue(TodoRowLine(todo: todo(.failed), waveRunning: false, worker: nil).stateIsWarning)
        XCTAssertEqual(TodoRowLine(todo: todo(.merged, assignee: "Claude Code"), waveRunning: true, worker: nil).plain, "Claude Code")
    }

    func testTheMarkSpinsOnlyWhileRunning() {
        XCTAssertEqual(TodoStatusIcon.mark(.running), .working)
        XCTAssertEqual(TodoStatusIcon.mark(.review), .running)
        XCTAssertEqual(TodoStatusIcon.mark(.queued), .open)
    }

    func testDecodesTheNewSpawnedAgentFields() throws {
        let json = #"{"paneId":"p1","workspaceId":"w","kind":"claude","harness":"claude","role":"task","status":"working","topic":"","runner":"local","title":"T2 rows","todoId":"T2"}"#
        let w = try JSONDecoder().decode(SpawnedAgent.self, from: Data(json.utf8))
        XCTAssertEqual(w.todoId, "T2")
        XCTAssertEqual(w.title, "T2 rows")
    }
}
