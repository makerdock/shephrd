import XCTest
@testable import Shephrd

/// Agent recovery on the wire (`AttentionItem.recovery`, the `attention` event's `recovering`) and what a failed Merge
/// leaves on the card. `Wire.swift` is shared with the iPhone app, so this covers both.
@MainActor
final class RecoveryTests: XCTestCase {
    private func card(_ status: String, merge: Bool = false) -> String {
        """
        {"id": "pr:https://github.com/a/b/pull/7", "workspaceId": "w1", "originWorkspaceId": "w2", "kind": "pr", "title": "Review x", "summary": "s", "at": 1,
         "orchestratorId": "w2:t1", "paneId": "w2:p1", "requestId": null, "options": [], "actions": [\(merge ? "\"merge\", " : "")"open", "dismiss"],
         "pr": {"url": "https://github.com/a/b/pull/7", "number": 7, "title": "x", "state": "open", "headSha": "abc"},
         "recovery": {"id": "rec_1", "status": "\(status)", "code": "some-new-code", "headline": "Cards is on it", "reason": null, "tried": null, "userAction": "Pick one",
          "orchestratorId": "w2:t1", "sessionName": "Cards", "requestId": null, "repo": "a/b", "attempts": 1, "startedAt": 1, "updatedAt": 2, "deadline": null}}
        """
    }

    func testRecoveringArrivesBesideTheVisibleCards() throws {
        let ev = "{\"type\": \"attention\", \"workspaceId\": \"w1\", \"items\": [\(card("needs-you"))], \"recovering\": [\(card("fixing"))]}"
        guard case .attention(_, let items, _, _, let recovering) = try JSONDecoder().decode(ServerEvent.self, from: Data(ev.utf8)) else { return XCTFail("not attention") }
        XCTAssertEqual(items.first?.recovery?.status, .needsYou)
        XCTAssertEqual(items.first?.recovery?.userAction, "Pick one")
        XCTAssertEqual(items.first?.isRecovering, false)
        XCTAssertEqual(items.first?.originWorkspaceId, "w2")
        XCTAssertEqual(recovering?.first?.isRecovering, true)
        guard case .attention(_, _, _, _, let none) = try JSONDecoder().decode(ServerEvent.self, from: Data(#"{"type": "attention", "workspaceId": "w1", "items": []}"#.utf8)) else { return XCTFail("not attention") }
        XCTAssertNil(none, "an older server")
    }

    func testAStatusThisBuildDoesNotKnowStillDecodes() throws {
        XCTAssertEqual(try JSONDecoder().decode(AttentionItem.self, from: Data(card("paused").utf8)).recovery?.status, .unknown)
    }

    /// A Merge whose failure an agent took leaves no error line and no "Retry merge": the card's recovery says it.
    func testAFailedMergeBeingRecoveredOffersNoRetry() throws {
        let store = AppStore(demo: true)
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(card("fixing").utf8))
        store.attention["w1"] = [item]
        let key = AppStore.mergeKey(item)
        store.mergeProgress[key] = .merging
        store.failMerge(key, AttentionMergeError(error: "Can't merge: it conflicts with main.", detail: "x", item: item, recoveryId: "rec_1"))
        XCTAssertNil(store.mergeProgress[key])
        XCTAssertNil(store.mergeFailures[key])
        XCTAssertFalse(item.canMerge)
        // A failure nobody is recovering (a network blip) keeps its line and its Retry, whatever the card's older recovery says.
        var plain = item
        plain.recovery?.status = .fixed
        plain.actions = ["merge", "open"]
        store.failMerge(key, AttentionMergeError(error: "Couldn't reach GitHub. Try again.", detail: nil, item: plain))
        XCTAssertEqual(store.mergeProgress[key], .failed("Couldn't reach GitHub. Try again."))
    }
}
