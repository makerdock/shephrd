import XCTest
@testable import Shephrd

/// The chat renders a window of its loaded thread (`ChatWindow.swift`).
final class ChatWindowTests: XCTestCase {
    private func msgs(_ n: Int) -> [ChatMessage] {
        (0..<n).map { ChatMessage(id: "m\($0)", role: .assistant, text: "\($0)", ts: Double($0) * 1000, tools: nil, prUrl: nil) }
    }

    func testAShortThreadIsRenderedWhole() {
        let w = ChatWindow()
        XCTAssertEqual(w.slice(msgs(10)).count, 10)
        XCTAssertEqual(w.hiddenCount(of: 10), 0)
    }

    func testALongThreadShowsItsNewestMessagesAndGrowsByAPage() {
        var w = ChatWindow()
        let all = msgs(3000)
        XCTAssertEqual(w.slice(all).map(\.id), all.suffix(ChatWindow.initialSize).map(\.id))
        XCTAssertEqual(w.slice(all).last?.id, "m2999", "the end stays rendered, so pinning to the bottom is unchanged")
        w.loadEarlier()
        XCTAssertEqual(w.slice(all).count, ChatWindow.initialSize + ChatWindow.step)
        XCTAssertEqual(w.hiddenCount(of: all.count), 3000 - w.size)
    }

    func testAJumpToAnOldMessageWidensTheWindowToIt() {
        var w = ChatWindow()
        let all = msgs(3000)
        let focus = ChatFocus(messageId: "m1200", at: 1_200_000)
        let i = ChatWindow.index(of: focus, in: all)
        XCTAssertEqual(i, 1200)
        w.reveal(index: i!, of: all.count)
        XCTAssertTrue(w.slice(all).contains { $0.id == "m1200" })
        XCTAssertTrue(w.slice(all).contains { $0.id == "m1190" }, "a margin above the target")
    }

    func testAFocusWithoutAMessageFallsBackToItsTime() {
        XCTAssertEqual(ChatWindow.index(of: ChatFocus(messageId: nil, at: 500_000), in: msgs(3000)), 499)
    }
}
