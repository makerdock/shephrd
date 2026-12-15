import Foundation
import XCTest
@testable import Shephrd

/// The Overview's Action items card: the wire shape (`ActionItemsSummary` in packages/shared) and when the card shows.
final class ActionItemsTests: XCTestCase {
    func testDecodesTheServerShapeAndTheSseEvent() throws {
        let json = """
        {"type":"action-items","summary":{"refreshing":false,
         "sources":[{"source":"granola","state":"ready","lastAt":1764040000000,"error":null},{"source":"wispr","state":"not-configured","lastAt":null,"error":null}],
         "items":[
          {"id":"granola:n1:0","source":"granola","summary":"Send Maya the deck","title":"Pricing sync","at":1764039000000,"work":null},
          {"id":"wispr:e1:0","source":"wispr","summary":"Book the dentist","title":"Dictation","at":1764038000000,
           "work":{"workspaceId":"w1","requestId":"req_1","at":1764039500000,"status":"in-progress","orchestratorId":null,"paneId":null,"sessionLabel":"Dentist"}}]}}
        """
        let ev = try JSONDecoder().decode(ServerEvent.self, from: Data(json.utf8))
        guard case .actionItems(let s) = ev else { return XCTFail("expected action-items, got \(ev)") }
        XCTAssertTrue(s.showsCard)
        XCTAssertEqual(s.status("wispr")?.state, "not-configured")
        XCTAssertEqual(s.items[0].sourceLabel, "Granola")
        XCTAssertEqual(s.items[1].work?.statusLabel, "In progress")
    }

    /// The id's ":" must reach the server as it is, not encoded twice ("%253A").
    func testAnItemIdIsNotEncodedTwice() {
        let req = APIClient().request("POST", "action-items/items/granola:n1:0a1b2c/dismiss")
        XCTAssertEqual(req.url?.absoluteString.contains("%25"), false)
        XCTAssertEqual(req.url?.path, "/api/action-items/items/granola:n1:0a1b2c/dismiss")
    }

    func testWisprTimestampForms() {
        let want = 1_797_242_400_000.0  // 2026-12-14T10:00:00Z
        for s in ["2026-12-14T10:00:00Z", "2026-12-14T10:00:00.000Z", "2026-12-14 10:00:00.000 +00:00", "2026-12-14 10:00:00", "1797242400", "1797242400000"] {
            XCTAssertEqual(WisprReader.millis(s), want, s)
        }
        XCTAssertNil(WisprReader.millis("yesterday"))
    }

    func testHidesWithNoItemsAndReplacesOrRemovesOne() {
        XCTAssertFalse(ActionItemsSummary().showsCard)
        let s = ActionItemsSummary.demo()
        XCTAssertTrue(s.showsCard)
        let id = s.items[0].id
        XCTAssertEqual(s.replacing(id, with: nil).items.count, s.items.count - 1)
    }
}
