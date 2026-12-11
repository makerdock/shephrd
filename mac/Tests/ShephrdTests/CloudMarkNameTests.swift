import XCTest
@testable import Shephrd

/// A cloud Session's stored name starts with "☁︎ "; the runner mark draws the glyph, so a displayed name must not.
final class CloudMarkNameTests: XCTestCase {
    private func orch(_ name: String) -> Orchestrator {
        Orchestrator(id: "w1:t1", workspaceId: "w1", name: name, leadPaneId: "w1:t1.lead", agents: [], status: .idle,
                     lastActivityAt: nil, spawnCount: nil, spawned: [], needsYou: false, verdict: nil, level: .project,
                     plan: nil, session: nil)
    }

    func testStripsLeadingCloudMark() {
        XCTAssertEqual("☁︎ eve skills + composer".withoutCloudMark, "eve skills + composer")
        XCTAssertEqual("☁︎eve".withoutCloudMark, "eve")
        XCTAssertEqual("local tab".withoutCloudMark, "local tab")
        XCTAssertEqual("a ☁︎ b".withoutCloudMark, "a ☁︎ b")
        XCTAssertEqual("☁︎".withoutCloudMark, "☁︎")
    }

    func testDisplayNameDropsTheMarkWithAndWithoutAFleetTag() {
        XCTAssertEqual(orch("☁︎ Todos").displayName, "Todos")
        XCTAssertEqual(orch("[blocked] ☁︎ Todos").displayName, "Todos")
        XCTAssertEqual(orch("Todos").displayName, "Todos")
    }
}
