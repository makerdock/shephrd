import XCTest
@testable import Shephrd

/// Cards the server cleared by itself (ClearedViews.swift): the `attention` event's `cleared` history decodes, a merged
/// card is simply absent from `items` (so it leaves live), and an older server's event without `cleared` leaves it nil.
final class ClearedTests: XCTestCase {
    func testAttentionEventCleared() throws {
        let cleared = #"{"id":"pr:https://github.com/o/r/pull/155","workspaceId":"w1","kind":"pr","title":"Review Short cards","label":"Merged #155 · auto-dismissed","reason":"merged","prs":[{"url":"https://github.com/o/r/pull/155","number":155,"repo":"o/r","title":"Short cards"}],"orchestratorId":null,"requestId":"req_1","at":1700000000000}"#
        let with = #"{"type":"attention","workspaceId":"w1","items":[],"snoozed":[],"cleared":[\#(cleared)]}"#
        guard case .attention(_, let items, _, let list, _) = try JSONDecoder().decode(ServerEvent.self, from: Data(with.utf8)) else { return XCTFail() }
        XCTAssertTrue(items.isEmpty, "the merged card is gone from the stack")
        XCTAssertEqual(list?.first?.label, "Merged #155 · auto-dismissed")
        XCTAssertEqual(list?.first?.prs.first?.number, 155)
        XCTAssertEqual(list?.first?.reason, "merged")

        let ended = #"{"id":"done:t1","workspaceId":"w1","kind":"done","title":"Q","label":"Request cancelled · auto-dismissed","reason":"request-cancelled","prs":[],"at":1}"#
        let one = #"{"type":"attention","workspaceId":"w1","items":[],"cleared":[\#(ended)]}"#
        guard case .attention(_, _, _, let endedList, _) = try JSONDecoder().decode(ServerEvent.self, from: Data(one.utf8)) else { return XCTFail() }
        XCTAssertNil(endedList?.first?.orchestratorId)
        XCTAssertEqual(endedList?.first?.prs.count, 0)

        let without = #"{"type":"attention","workspaceId":"w1","items":[]}"#
        guard case .attention(_, _, _, let none, _) = try JSONDecoder().decode(ServerEvent.self, from: Data(without.utf8)) else { return XCTFail() }
        XCTAssertNil(none, "an older server sends no cleared list: keep what we have")
    }

    /// A card a newer one covered (server card-dedupe.ts): `superseded` with the new card's id, and the chat card's
    /// `supersededBy`; an older server's card without them still decodes.
    func testSupersededCardDecodes() throws {
        let row = #"{"id":"ask:req_1","workspaceId":"w1","kind":"approval","title":"Merge #152?","label":"Superseded by “Merge #152, #153 and #154?” · auto-dismissed","reason":"superseded","supersededBy":"ask:req_3","prs":[],"orchestratorId":null,"requestId":"req_1","at":1}"#
        let ev = #"{"type":"attention","workspaceId":"w1","items":[],"cleared":[\#(row)]}"#
        guard case .attention(_, _, _, let list, _) = try JSONDecoder().decode(ServerEvent.self, from: Data(ev.utf8)) else { return XCTFail() }
        XCTAssertEqual(list?.first?.reason, "superseded")
        XCTAssertEqual(list?.first?.supersededBy, "ask:req_3")

        let chat = #"{"kind":"decision","question":"Merge #152?","refs":[],"anchor":{"paneId":"agent:w1","at":1},"choices":[],"chosen":null,"supersededBy":"ask:req_3"}"#
        XCTAssertEqual(try JSONDecoder().decode(ChatQuestion.self, from: Data(chat.utf8)).supersededBy, "ask:req_3")
        let old = #"{"kind":"decision","question":"Merge #152?","anchor":{"paneId":"agent:w1","at":1}}"#
        XCTAssertNil(try JSONDecoder().decode(ChatQuestion.self, from: Data(old.utf8)).supersededBy)
    }

    @MainActor
    func testEventReplacesTheHistory() throws {
        let store = AppStore(demo: true)
        let ev = #"{"type":"attention","workspaceId":"w1","items":[],"cleared":[{"id":"a","workspaceId":"w1","kind":"pr","title":"T","label":"Merged #1 · auto-dismissed","reason":"merged","prs":[],"at":1}]}"#
        store.apply(try JSONDecoder().decode(ServerEvent.self, from: Data(ev.utf8)))
        XCTAssertEqual(store.clearedItems("w1").map(\.id), ["a"])
    }
}
