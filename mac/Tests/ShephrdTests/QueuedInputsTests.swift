import XCTest
@testable import Shephrd

/// The chat's "· N queued" list: the server's `queue` decodes, and an unknown kind or a missing list never throws.
final class QueuedInputsTests: XCTestCase {
    private func state(_ extra: String) throws -> WorkspaceAgentState {
        let json = #"{"workspaceId":"w1","harness":"claude","sessionId":"s","status":"working","approval":null,"queued":2,"error":null,"lastActivityAt":1\#(extra)}"#
        return try JSONDecoder().decode(WorkspaceAgentState.self, from: Data(json.utf8))
    }

    func testQueueDecodesInOrder() throws {
        let s = try state(#","queue":[{"id":"q1","kind":"message","text":"hi","at":1},{"id":"q2","kind":"report","text":"done","at":2}]"#)
        XCTAssertEqual(s.queue?.map(\.id), ["q1", "q2"])
        XCTAssertEqual(s.queue?.map(\.kind), [.message, .report])
    }

    func testUnknownKindAndMissingQueueDoNotThrow() throws {
        let s = try state(#","queue":[{"id":"q1","kind":"carrier-pigeon","text":"","at":1}]"#)
        XCTAssertEqual(s.queue?.first?.kind, .unknown)
        XCTAssertEqual(s.queue?.first?.kind.label, "Input")
        XCTAssertNil(try state("").queue)
    }

    func testEveryKindHasALabel() {
        for k in [QueuedInputKind.message, .report, .reminder, .supervisor, .prodwatch] { XCTAssertFalse(k.label.isEmpty) }
    }
}
