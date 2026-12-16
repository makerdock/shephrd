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
        w.loadEarlier(in: all)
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

    // MARK: Reading further up (`hold`)

    /// New messages at the end took a row away at the top for each: what you were reading slid up.
    func testNewMessagesTakeNoRowAwayWhileYouReadFurtherUp() {
        var w = ChatWindow()
        let all = msgs(410)
        let before = Array(all.prefix(400))
        w.hold(in: before)
        XCTAssertEqual(w.slice(before).first?.id, "m280")
        XCTAssertEqual(w.slice(all).first?.id, "m280", "the first row stays")
        XCTAssertEqual(w.slice(all).last?.id, "m409")
        var c = w
        w.release()
        XCTAssertEqual(w.slice(all).count, ChatWindow.initialSize, "back at the end by hand: the newest ones only")
        w = c
        w.collapse()
        XCTAssertEqual(w.slice(all).count, ChatWindow.tailRows, "a jump to the newest: the rows the end is made of, nothing above")
        XCTAssertEqual(w.slice(all).last?.id, "m409")
    }

    func testReachingTheTopWhileHoldingShowsExactlyAPageMore() {
        var w = ChatWindow()
        let all = msgs(1000)
        w.hold(in: Array(all.prefix(400)))
        w.loadEarlier(in: all)
        XCTAssertEqual(w.slice(all).first?.id, "m220", "600 new messages don't use the page up")
    }

    func testAnOlderPageFromTheServerShowsAboveAHeldRow() {
        var w = ChatWindow()
        let all = msgs(160)
        w.loadEarlier(in: all)
        w.hold(in: Array(all.suffix(100)))
        XCTAssertEqual(w.slice(all).first?.id, "m0")
        XCTAssertEqual(ChatWindow().slice([]).count, 0)
    }

    func testAThreadThatWasReplacedFallsBackToItsNewest() {
        var w = ChatWindow()
        w.hold(in: msgs(400))
        let other = (0..<300).map { ChatMessage(id: "x\($0)", role: .assistant, text: "", ts: Double($0)) }
        XCTAssertEqual(w.start(in: other), 300 - ChatWindow.initialSize)
    }

    // MARK: The eager tail (`ChatTail`)

    private func items(_ n: Int) -> [ChatItem] { msgs(n).map(ChatItem.text) }

    /// Each new row pushed one from the tail into the lazy stack, which builds it again.
    func testTheSplitStaysAtItsRowAndMovesInSteps() {
        var t = ChatTail()
        t.settle(items(100), following: true)
        XCTAssertEqual(t.split(items(100), following: true), 100 - ChatWindow.tailRows)
        var moves = 0
        for n in 101...200 {
            let split = t.split(items(n), following: true)
            let eager = n - split
            XCTAssertGreaterThanOrEqual(eager, ChatWindow.tailRows, "the end is always built")
            XCTAssertLessThanOrEqual(eager, ChatTail.most)
            let was = t
            t.settle(items(n), following: true)
            if t != was { moves += 1 }
        }
        XCTAssertLessThanOrEqual(moves, 6, "100 new rows moved the split \(moves) times")
    }

    func testTheSplitHoldsLongerWhileReading() {
        var t = ChatTail()
        t.settle(items(100), following: false)
        XCTAssertEqual(t.split(items(100 + ChatTail.mostWhileReading - ChatWindow.tailRows), following: false), 84)
        XCTAssertEqual(t.split(items(200), following: false), 184, "bounded, however much arrives")
    }

    func testAPageAboveAShortThreadStillLeavesTheNewestRowsEager() {
        var t = ChatTail()
        t.settle(Array(items(60).suffix(5)), following: true)
        XCTAssertEqual(t.split(items(60), following: true), 60 - ChatWindow.tailRows)
        XCTAssertEqual(t.split([], following: true), 0)
    }
}
