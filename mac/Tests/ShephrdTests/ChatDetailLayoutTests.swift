import XCTest
@testable import Shephrd

/// The chat-first split's widths (`ChatDetailLayout`). Regression: the Project tab pinned the chat at 440 pt and gave
/// the detail column everything else (~790 pt at a 1510 pt window, ~1360 pt at 2080 pt).
final class ChatDetailLayoutTests: XCTestCase {
    /// The user's window (1510 pt) leaves ~1277 pt for the tab; the reported ~1850 pt content; the minimum window.
    let userWindow: CGFloat = 1277
    let wide: CGFloat = 1850
    let minimumWindow: CGFloat = 948

    func testChatIsThePrimaryColumnAtTheUsersWindowSize() {
        let detail = ChatDetailLayout.detailWidth(stored: 0, total: userWindow)
        XCTAssertGreaterThanOrEqual(detail, 360)
        XCTAssertLessThanOrEqual(detail, 420)
        XCTAssertGreaterThan(userWindow - detail, 2 * detail, "the chat gets well over half the width")
    }

    func testDefaultDetailWidthStopsGrowingOnWideWindows() {
        XCTAssertEqual(ChatDetailLayout.detailWidth(stored: 0, total: wide), 420)
        XCTAssertEqual(ChatDetailLayout.detailWidth(stored: 0, total: 4000), 420)
    }

    func testDraggedWidthIsKeptWithinBounds() {
        XCTAssertEqual(ChatDetailLayout.detailWidth(stored: 380, total: wide), 380)
        XCTAssertEqual(ChatDetailLayout.detailWidth(stored: 100, total: wide), ChatDetailLayout.minDetail)
        XCTAssertEqual(ChatDetailLayout.detailWidth(stored: 900, total: wide), ChatDetailLayout.maxDetail)
    }

    func testDraggedWidthNeverSqueezesTheChat() {
        let total: CGFloat = 1000
        let detail = ChatDetailLayout.detailWidth(stored: 460, total: total)
        XCTAssertGreaterThanOrEqual(total - detail, ChatDetailLayout.minChat)
    }

    func testNarrowWindowsCollapseTheDetailColumn() {
        XCTAssertTrue(ChatDetailLayout.isNarrow(total: minimumWindow))
        XCTAssertFalse(ChatDetailLayout.isNarrow(total: userWindow))
        XCTAssertFalse(ChatDetailLayout.isNarrow(total: ChatDetailLayout.minChat + ChatDetailLayout.minDetail))
    }
}
