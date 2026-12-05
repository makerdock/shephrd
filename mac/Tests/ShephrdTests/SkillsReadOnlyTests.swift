import Foundation
import XCTest

/// The iPhone's Skills page is read-only: nothing in its sources calls a skills route with a write verb. The phone's
/// allowlist has only the two GETs; this pins the client side of that.
final class SkillsReadOnlyTests: XCTestCase {
    private func source(_ rel: String) throws -> String {
        let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
        return try String(contentsOf: root.appendingPathComponent(rel), encoding: .utf8)
    }

    func testPhoneSkillsCodeCallsOnlyGets() throws {
        let page = try source("mobile/Sources/SkillsView.swift")
        for verb in ["POST", "PUT", "PATCH", "DELETE"] { XCTAssertFalse(page.contains("\"\(verb)\""), "SkillsView.swift uses \(verb)") }
        let client = try source("mobile/Sources/LanClient.swift")
        let calls = client.components(separatedBy: "\n").filter { $0.contains("api/skills") || $0.contains("/skills\"") }
        XCTAssertFalse(calls.isEmpty)
        for line in calls where line.contains("send(") {
            XCTAssertTrue(line.contains("\"GET\""), "a skills call that isn't a GET: \(line)")
        }
        XCTAssertFalse(page.contains("Button"), "the Skills page has no controls")
    }
}
