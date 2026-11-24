import XCTest
@testable import Shephrd

/// A Needs-you card whose Session closed (server card-targets.ts): no tab or pane, `closedId` for Open (its transcript),
/// and the "Fix checks" helpers. `Wire.swift` is shared with the iPhone app, so this covers both.
final class CardTargetDecodingTests: XCTestCase {
    func testClosedSessionCardDecodesWithClosedId() throws {
        let json = """
        {"id": "outcome:req_763e0f9c", "workspaceId": "w13P", "kind": "plan", "title": "Review plan: Streamer reactions", "summary": "s",
         "at": 1, "orchestratorId": null, "paneId": null, "closedId": "cs_05cde71c", "requestId": "req_763e0f9c", "pr": null, "options": [],
         "actions": ["approve", "request-changes", "open", "dismiss"],
         "delivery": {"outcome": "plan", "summary": "s", "artifactId": "art-0123456789ab", "deliveredAt": 1}}
        """
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(json.utf8))
        XCTAssertNil(item.orchestratorId)
        XCTAssertNil(item.paneId)
        XCTAssertEqual(item.closedId, "cs_05cde71c")
    }

    func testOlderCardWithoutClosedIdStillDecodes() throws {
        let json = """
        {"id": "done:w1:t1", "workspaceId": "w1", "kind": "done", "title": "X is asking you", "summary": "s", "at": 1,
         "orchestratorId": "w1:t1", "paneId": "w1:p1", "requestId": null, "pr": null, "options": [], "actions": ["open", "dismiss"],
         "chat": null}
        """
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(json.utf8))
        XCTAssertNil(item.closedId)
    }

    func testChatAnchorCarriesTheAskingTab() throws {
        let a = try JSONDecoder().decode(ChatAnchor.self, from: Data(#"{"paneId": "w1:p5", "at": 2, "messageId": null, "orchestratorId": "w1:t5"}"#.utf8))
        XCTAssertEqual(a.orchestratorId, "w1:t5")
        let old = try JSONDecoder().decode(ChatAnchor.self, from: Data(#"{"paneId": "agent:w1", "at": 2}"#.utf8))
        XCTAssertNil(old.orchestratorId)
    }

    func testFailingChecksAreNotRepeatedAndFixChecksNamesThePr() throws {
        let json = """
        {"id": "pr:x", "workspaceId": "w1", "kind": "pr", "title": "Review x", "summary": "s", "at": 1, "orchestratorId": "w1:t1",
         "paneId": "w1:p1", "requestId": null, "mergeBlocker": "checks failing", "options": [], "actions": ["open", "dismiss"],
         "pr": {"url": "https://github.com/a/b/pull/401", "number": 401, "title": "fix", "checks": "failing", "state": "open"}}
        """
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(json.utf8))
        XCTAssertTrue(item.blockedByChecks)
        XCTAssertTrue(item.fixChecksPrompt.contains("https://github.com/a/b/pull/401"))
        var conflicts = item
        conflicts.mergeBlocker = "conflicts"
        XCTAssertFalse(conflicts.blockedByChecks)
    }

    /// `GET /attention/pr-status` after the PR merged elsewhere: "✓ Merged" with Dismiss, no Merge, no Fix.
    func testPrStatusOfAPrMergedElsewhereIsSettled() throws {
        let json = """
        {"item": {"id": "pr:https://github.com/a/b/pull/84", "workspaceId": "w1", "kind": "pr", "title": "Review x", "summary": "s",
         "at": 1, "orchestratorId": "w1:t1", "paneId": "w1:p1", "requestId": null, "mergeBlocker": "merged", "options": [],
         "actions": ["open", "dismiss"],
         "pr": {"url": "https://github.com/a/b/pull/84", "number": 84, "title": "x", "state": "merged", "mergeable": null,
                "mergeState": "UNKNOWN", "readAt": 1795542702543, "base": "main"}}}
        """
        let item = try JSONDecoder().decode(AttentionPrStatus.self, from: Data(json.utf8)).item
        XCTAssertTrue(item.prSettled)
        XCTAssertFalse(item.canMerge)
        XCTAssertTrue(item.actions.contains("dismiss"))
        XCTAssertNil(item.fixProblem)
        XCTAssertEqual(item.pr?.mergeState, "UNKNOWN")
    }

    /// A refused merge: one plain line, gh's words for Details, the card read again (now conflicting → Fix conflicts).
    func testMergeErrorCarriesThePlainLineAndTheFreshCard() throws {
        let json = """
        {"error": "Can't merge: it conflicts with main.", "detail": "X Pull request a/b#84 is not mergeable",
         "item": {"id": "pr:x", "workspaceId": "w1", "kind": "pr", "title": "Review x", "summary": "s", "at": 1, "orchestratorId": null,
          "paneId": null, "closedId": "cs_1", "requestId": null, "mergeBlocker": "conflicts", "options": [], "actions": ["open", "dismiss"],
          "pr": {"url": "https://github.com/a/b/pull/84", "number": 84, "title": "x", "state": "open", "mergeable": false, "mergeState": "DIRTY"}}}
        """
        let e = try JSONDecoder().decode(AttentionMergeError.self, from: Data(json.utf8))
        XCTAssertEqual(e.error, "Can't merge: it conflicts with main.")
        XCTAssertFalse(e.error.contains("gh pr merge"))
        XCTAssertEqual(e.item?.fixProblem, .conflicts)
        XCTAssertEqual(e.item?.blockedByConflicts, true)
        XCTAssertEqual(e.item?.prSettled, false)
        // An older server's bare error still decodes.
        let old = try JSONDecoder().decode(AttentionMergeError.self, from: Data(#"{"error": "It can't be merged: conflicts."}"#.utf8))
        XCTAssertNil(old.item)
        XCTAssertNil(old.detail)
    }

    func testFixResultDecodes() throws {
        let r = try JSONDecoder().decode(AttentionFixResult.self, from: Data(#"{"ok": true, "sentTo": "w1:t9", "reopened": true}"#.utf8))
        XCTAssertTrue(r.reopened)
        XCTAssertEqual(r.sentTo, "w1:t9")
    }
}
