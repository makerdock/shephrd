import XCTest
@testable import Shephrd

/// `SessionTodo` / `Orchestrator.todos` (server `store/session-todos.ts`): decoding, the grouping the views draw, and the fixtures.
final class SessionTodoTests: XCTestCase {
    private let json = """
    [{"id":"s1","title":"Write the store","status":"in_progress","declinedReason":null,"parentId":null,"addedBy":"agent",
      "log":[{"at":1,"by":"agent","text":"s2 did the schema","subtaskId":"s2"}],"createdAt":1,"updatedAt":2,"completedAt":null},
     {"id":"s2","title":"Schema","status":"done","declinedReason":null,"parentId":"s1","addedBy":"orchestrator","log":[],"createdAt":1,"updatedAt":2,"completedAt":2},
     {"id":"s3","title":"Dark-mode shots","status":"declined","declinedReason":"No visual surface","parentId":null,"addedBy":"user","log":[],"createdAt":1,"updatedAt":2,"completedAt":2},
     {"id":"s4","title":"From a newer server","status":"blocked-on-review","parentId":null,"addedBy":"robot","createdAt":1,"updatedAt":2}]
    """

    func testDecodesStatusesAndStaysLenient() throws {
        let todos = try JSONDecoder().decode([SessionTodo].self, from: Data(json.utf8))
        XCTAssertEqual(todos.map(\.status), [.inProgress, .done, .declined, .unknown])
        XCTAssertEqual(todos[0].log.first?.subtaskId, "s2")
        XCTAssertEqual(todos[2].declinedReason, "No visual surface")
        XCTAssertEqual(todos[3].addedBy, .unknown)
        XCTAssertTrue(todos[3].log.isEmpty, "a missing log decodes empty")
    }

    func testGroupsSubtasksUnderTheirParentAndCounts() throws {
        let todos = try JSONDecoder().decode([SessionTodo].self, from: Data(json.utf8))
        let groups = todos.grouped
        XCTAssertEqual(groups.map(\.item.id), ["s1", "s3", "s4"])
        XCTAssertEqual(groups[0].subtasks.map(\.id), ["s2"])
        XCTAssertEqual(todos.openCount, 1)
        XCTAssertEqual(todos.settledCount, 3)
    }

    func testOrchestratorWithoutTodosDecodesEmpty() throws {
        let o = try JSONDecoder().decode(Orchestrator.self, from: Data(#"{"id":"w:t1","workspaceId":"w","name":"n","leadPaneId":"p","status":"idle","needsYou":false}"#.utf8))
        XCTAssertTrue(o.todos.isEmpty)
    }

    func testFixturesCoverTheWorstCase() {
        XCTAssertEqual(SessionTodosFixtures.worst.count, 50)
        XCTAssertTrue(SessionTodosFixtures.worst.contains { $0.status == .declined && ($0.declinedReason ?? "").count > 200 })
        XCTAssertTrue(SessionTodosFixtures.typical.contains { $0.parentId != nil })
        let ids = SessionTodosFixtures.worst.map(\.id)
        XCTAssertEqual(Set(ids).count, ids.count, "ids are unique")
    }
}
