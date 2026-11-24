import XCTest
@testable import Shephrd

/// Session outcomes on the wire (`SessionOutcome`, `OutcomeDelivery` in packages/shared): an outcome card decodes with
/// its delivery and decisions, older payloads (no outcome) still decode, and an outcome the app doesn't know yet becomes
/// `.unknown` instead of dropping the card. `Wire.swift` is shared with the iPhone app, so this covers both.
final class OutcomeDecodingTests: XCTestCase {
    func testOpsCardDecodesWithDeliveryAndDecisions() throws {
        let json = """
        {"id": "outcome:req_1", "workspaceId": "w1", "kind": "ops", "title": "Needs you to act: TestFlight", "summary": "Needs 2FA",
         "at": 1, "orchestratorId": "w1:t1", "paneId": "w1:p1", "requestId": "req_1", "pr": null, "options": [],
         "actions": ["done", "retry", "open", "dismiss"],
         "delivery": {"outcome": "ops", "summary": "Needs 2FA", "artifactId": null, "path": null, "link": null, "details": null,
                      "command": "asc auth login", "orchestratorId": "w1:t1", "deliveredAt": 1}}
        """
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(json.utf8))
        XCTAssertEqual(item.kind, .ops)
        XCTAssertEqual(item.delivery?.command, "asc auth login")
        XCTAssertEqual(item.decisions, [.done, .retry])
    }

    func testPlanDecisionsKeepButtonOrder() throws {
        let json = """
        {"id": "outcome:req_2", "workspaceId": "w1", "kind": "plan", "title": "Review plan: X", "summary": "s", "at": 1,
         "actions": ["approve", "request-changes", "dismiss"],
         "delivery": {"outcome": "plan", "summary": "s", "artifactId": "art-0123456789ab", "deliveredAt": 1}}
        """
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(json.utf8))
        XCTAssertEqual(item.decisions, [.approve, .requestChanges])
        XCTAssertEqual(item.delivery?.artifactId, "art-0123456789ab")
    }

    func testRequestWithoutOutcomeAndUnknownOutcome() throws {
        let old = #"{"id": "req_3", "workspaceId": "w1", "text": "t", "status": "review", "sessions": [], "prs": []}"#
        let r = try JSONDecoder().decode(RequestRecord.self, from: Data(old.utf8))
        XCTAssertNil(r.outcome)
        XCTAssertNil(r.delivery)
        let future = #"{"id": "req_4", "workspaceId": "w1", "text": "t", "outcome": "video", "status": "done", "decision": {"kind": "approve", "note": null, "at": 2}}"#
        let f = try JSONDecoder().decode(RequestRecord.self, from: Data(future.utf8))
        XCTAssertEqual(f.outcome, .unknown)
        XCTAssertEqual(f.decision?.kind, .approve)
        let card = #"{"id": "x", "workspaceId": "w1", "kind": "video", "title": "t", "summary": "", "at": 1}"#
        XCTAssertEqual(try JSONDecoder().decode(AttentionItem.self, from: Data(card.utf8)).kind, .unknown)
    }
}
