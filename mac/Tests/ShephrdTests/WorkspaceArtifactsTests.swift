import XCTest
@testable import Shephrd

/// `GET /api/public-host/artifacts` (`WorkspaceArtifacts`, packages/shared/src/public-host.ts): the Workspace's Artifacts section.
final class WorkspaceArtifactsTests: XCTestCase {
    private let json = #"""
    {"publicHostRunning": true, "items": [
      {"artifact": {"id": "art-0123456789ab", "workspaceId": "w1", "orchestratorId": null, "ownerName": "Workspace agent", "title": "Plan",
                    "kind": "plan", "format": "html", "summary": null, "files": 1, "bytes": 10, "version": 2, "createdAt": 1, "updatedAt": 2,
                    "path": "/api/artifacts/art-0123456789ab/"},
       "commentCount": 3, "missing": false, "publicUrl": "http://localhost:4850/a/art-0123456789ab"},
      {"artifact": {"id": "art-ba9876543210", "workspaceId": "w1", "orchestratorId": "w1:t2", "ownerName": null, "title": "Gone",
                    "kind": "report", "format": "markdown", "summary": null, "files": 1, "bytes": 10, "version": 1, "createdAt": 1, "updatedAt": 1,
                    "path": "/api/artifacts/art-ba9876543210/"},
       "commentCount": 0, "missing": true, "publicUrl": null}]}
    """#

    func testDecodes() throws {
        let r = try JSONDecoder().decode(WorkspaceArtifacts.self, from: Data(json.utf8))
        XCTAssertTrue(r.publicHostRunning)
        XCTAssertEqual(r.items.map(\.commentCount), [3, 0])
        XCTAssertEqual(r.items.map(\.missing), [false, true])
        XCTAssertEqual(r.items[0].publicUrl, "http://localhost:4850/a/art-0123456789ab")
        XCTAssertNil(r.items[1].publicUrl)
    }

    func testEmptyList() throws {
        let r = try JSONDecoder().decode(WorkspaceArtifacts.self, from: Data(#"{"publicHostRunning": false}"#.utf8))
        XCTAssertTrue(r.items.isEmpty)
    }
}
