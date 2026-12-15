import AppKit
import Observation
import SwiftUI
import XCTest
@testable import Shephrd

/// What moves the Mac chat, and what must not (`ScrollBottomState.move(for:)`, ChatScroll.swift).
final class ChatScrollMoveTests: XCTestCase {
    /// At the end: the marker is the last point of the content, on the viewport's bottom edge.
    private func atEnd() -> ScrollBottomState {
        var s = ScrollBottomState()
        s.height = 600
        s.markerTop = 599
        s.tracksIntent = true
        return s
    }

    private func readingUp(by points: CGFloat = 2_000) -> ScrollBottomState {
        var s = atEnd()
        s.userScrolled(up: true)
        s.markerTop += points
        return s
    }

    private func place(_ row: String = "m5", top: CGFloat = 40, height: CGFloat = 100) -> ReadingPlace {
        ReadingPlace(row: row, ts: 5, top: top, height: height, first: "m0")
    }

    func testOpeningLandsOnTheEnd() {
        var s = atEnd()
        XCTAssertEqual(s.move(for: .opened), .end(animated: false))
    }

    func testASendFromFurtherUpGoesToTheEnd() {
        var near = readingUp(by: 300)
        XCTAssertEqual(near.move(for: .toNewest), .end(animated: true), "a short way glides")
        XCTAssertTrue(near.following)
        var far = readingUp(by: 9_000)
        XCTAssertEqual(far.move(for: .toNewest), .end(animated: false), "no blank rows streaming past")
    }

    func testASendAtTheEndLeavesItToTheAnchor() {
        var s = atEnd()
        XCTAssertNil(s.move(for: .toNewest))
    }

    /// Following again from 40 pt above the end: the newest line stayed under the edge, and not even a send moved it.
    func testFollowingButOffTheEndLandsOnIt() {
        var s = atEnd()
        s.markerTop = 640
        XCTAssertEqual(s.move(for: .rested), .end(animated: true))
        XCTAssertEqual(s.move(for: .toNewest), .end(animated: true))
        s.markerTop = 560
        XCTAssertEqual(s.move(for: .rested), .end(animated: true), "scrolled past the end")
        s.markerTop = 599
        XCTAssertNil(s.move(for: .rested), "on it: nothing to do")
        s.markerTop = 640
        s.userScrolling = true
        XCTAssertNil(s.move(for: .rested), "not under a finger")
    }

    func testRowsAboveKeepTheRowYouAreReading() {
        var s = readingUp()
        XCTAssertEqual(s.move(for: .rowsAbove(place())), .keep("m5", anchor: 40 / 500))
        XCTAssertFalse(s.following)
        XCTAssertNil(s.move(for: .rowsAbove(nil)))
        var end = atEnd()
        XCTAssertNil(end.move(for: .rowsAbove(place())), "following: the end is kept by the anchor")
    }

    /// `scrollTo` lines up the row's point at `a` with the viewport's: the row's top is back where it was.
    func testTheAnchorPutsTheRowBackWhereItWas() {
        for (top, height) in [(40.0, 100.0), (-350, 500), (90, 1_400), (-900, 1_400)] as [(CGFloat, CGFloat)] {
            let a = place(top: top, height: height).anchor(viewport: 600)
            XCTAssertEqual(a * 600 - a * height, top, accuracy: 0.01)
        }
        XCTAssertEqual(place(top: -50, height: 600).anchor(viewport: 600), 0, "as tall as the viewport: no such point")
    }

    /// "Show in chat" for a message above the rendered rows: widening the window put rows above, and the scroll back to the
    /// old first row ran after the jump and won.
    func testAJumpToAMessageWinsOverTheRowsItBringsIn() {
        var s = atEnd()
        XCTAssertEqual(s.move(for: .show(row: "m9", animated: true)), .row("m9", animated: true))
        XCTAssertFalse(s.following)
        XCTAssertEqual(s.move(for: .rowsAbove(place())), .row("m9", animated: false))
        s.userScrolled(up: true)
        XCTAssertEqual(s.move(for: .rowsAbove(place())), .keep("m5", anchor: 40 / 500), "a scroll by hand ends the jump")
    }

    func testASendEndsAJump() {
        var s = atEnd()
        _ = s.move(for: .show(row: "m9", animated: true))
        XCTAssertNotNil(s.move(for: .toNewest))
        XCTAssertNil(s.jumping)
    }

    // MARK: Reading places

    @MainActor func testThePlaceFromBeforeTheRowsArrivedIsUsedWhicheverIsMeasuredFirst() {
        let heardFirst = ReadingPlaces()
        heardFirst.record(place("m5"))
        XCTAssertEqual(heardFirst.place(before: "old0")?.row, "m5")
        let measuredFirst = ReadingPlaces()
        measuredFirst.record(place("m5"))
        measuredFirst.record(ReadingPlace(row: "old3", ts: 1, top: 0, height: 50, first: "old0"))
        measuredFirst.record(ReadingPlace(row: "old4", ts: 1, top: 0, height: 50, first: "old0"))
        XCTAssertEqual(measuredFirst.place(before: "old0")?.row, "m5")
    }

    func testARowThatEarlierToolCallsJoinedIsStillFound() {
        func tool(_ i: Int) -> ChatMessage { ChatMessage(id: "t\(i)", role: .tool, text: "", ts: Double(i), tools: [ToolCall(name: "Bash", hint: nil)]) }
        let reply = ChatMessage(id: "r", role: .assistant, text: "Done", ts: 9)
        let before = ChatItem.build([tool(3), tool(4), reply])
        let after = ChatItem.build([tool(1), tool(2), tool(3), tool(4), reply])
        XCTAssertNotEqual(before[0].id, after[0].id, "the block is named after its first message")
        let p = ReadingPlace(row: before[0].id, ts: before[0].ts, top: 0, height: 20, first: before[0].id)
        XCTAssertEqual(ChatItem.row(at: p, in: after), after[0].id)
        XCTAssertNil(ChatItem.row(at: p, in: [.text(reply)]), "another thread")
    }

    // MARK: "Show in chat"

    private func msgs(_ range: ClosedRange<Int>) -> [ChatMessage] {
        range.map { ChatMessage(id: "m\($0)", role: .assistant, text: "\($0)", ts: Double($0) * 10_000) }
    }

    func testAFocusWaitsForItsMessage() {
        let focus = ChatFocus(messageId: "m5", at: 50_000)
        func step(_ m: [ChatMessage], loaded: Bool = true, older: Bool = true, pages: Int = 0) -> ChatFocusStep {
            ChatFocusStep.next(focus, in: m, loaded: loaded, hasOlder: older, pages: pages)
        }
        XCTAssertEqual(step([], loaded: false), .wait)
        XCTAssertEqual(step([ChatMessage(id: "local-1", role: .user, text: "hi", ts: 1)]), .wait, "only a message not echoed yet")
        XCTAssertEqual(step(msgs(50...60), loaded: false), .wait, "what the event stream left of a chat never opened")
        XCTAssertEqual(step(msgs(50...60)), .loadOlder)
        XCTAssertEqual(step(msgs(50...60), pages: ChatFocusStep.maxPages), .giveUp)
        XCTAssertEqual(step(msgs(50...60), older: false), .show, "not in the transcript: the nearest")
        XCTAssertEqual(step(msgs(1...60)), .show)
    }

    // MARK: The open work block

    private func block(_ id: String, ts: Double) -> ChatItem { .work(WorkBlock(id: id, steps: [ToolCall(name: "Bash", hint: nil)], start: ts, end: ts)) }
    private func user(_ id: String) -> ChatItem { .text(ChatMessage(id: id, role: .user, text: "go", ts: 5)) }
    private let reply = ChatItem.text(ChatMessage(id: "r", role: .assistant, text: "ok", ts: 4))

    /// A send sprang the finished turn's block open above it, until the new turn's first tool call.
    func testAFinishedTurnsBlockStaysClosedWhenTheNextTurnStarts() {
        let done = block("w1", ts: 1)
        XCTAssertEqual(ChatItem.openWork([done], working: true), "w1")
        XCTAssertEqual(ChatItem.openWork([done, reply], working: true), "w1", "text between its tool calls")
        XCTAssertNil(ChatItem.openWork([done], working: false))
        XCTAssertNil(ChatItem.openWork([done, reply, user("u1")], working: true))
        XCTAssertNil(ChatItem.openWork([done, reply, user("local-1")], working: true, finished: "w1"), "sent, not echoed yet")
        XCTAssertEqual(ChatItem.openWork([done, user("local-1")], working: true), "w1", "sent mid-turn: the agent is still in it")
        XCTAssertEqual(ChatItem.openWork([done, user("u1"), block("w2", ts: 6)], working: true, finished: "w1"), "w2")
    }

    /// The transcript and the status are polled apart: the tool call can come first, while the agent still reads as idle.
    func testABlockThatArrivedBeforeTheStatusOpensOnceTheAgentIsWorking() {
        let running = [block("w1", ts: 1), reply, user("u1"), block("w2", ts: 6)]
        XCTAssertNil(ChatItem.openWork(running, working: false, finished: "w2"))
        XCTAssertEqual(ChatItem.openWork(running, working: true, finished: "w2"), "w2")
    }

    // MARK: Folds

    /// A stored flip of the default meant the opposite once the run ended.
    func testWhatYouClosedStaysClosedWhenTheDefaultChanges() {
        XCTAssertTrue(FoldChoice.open(choice: nil, default: true))
        XCTAssertFalse(FoldChoice.open(choice: false, default: true), "closed while it ran")
        XCTAssertFalse(FoldChoice.open(choice: false, default: false), "and after")
        XCTAssertTrue(FoldChoice.open(choice: true, default: false))
    }

    // MARK: The ↓ button's count

    func testTheBadgeCountsTheAgentsTextsAfterTheOneYouLeft() {
        let left = msgs(50...60)
        let mark = ChatUnread.mark(left + [ChatMessage(id: "local-1", role: .user, text: "hi", ts: 1)])
        XCTAssertEqual(mark, "m60")
        XCTAssertEqual(ChatUnread.count(msgs(1...60), after: mark), 0, "an older page is not new")
        let tool = ChatMessage(id: "t", role: .tool, text: "", ts: 1)
        let silent = ChatMessage(id: "s", role: .assistant, text: " ", ts: 1, tools: [ToolCall(name: "Bash", hint: nil)])
        let mine = ChatMessage(id: "u", role: .user, text: "ok", ts: 1)
        XCTAssertEqual(ChatUnread.count(left + [tool, silent, mine] + msgs(61...62), after: mark), 2)
        XCTAssertEqual(ChatUnread.count(left, after: nil), 0)
    }
}

/// The same, in the real chat in an off-screen window: the row a reader is on stays where it is.
@MainActor
final class ChatScrollHostedTests: XCTestCase {
    private let pane = "scroll-chat"
    private let size = NSSize(width: 820, height: 640)

    @Observable final class Tab { var pane = "scroll-chat" }
    private struct Host: View {
        var tab: Tab
        var body: some View { ChatView(paneId: tab.pane, orchestrator: nil, placeholder: "Ask", hint: "") }
    }

    override func tearDown() {
        RenderProbe.enabled = false
        RenderProbe.reset()
        TestWindow.closeAll()
        super.tearDown()
    }

    private func msg(_ i: Int, pane: String? = nil) -> ChatMessage {
        ChatMessage(id: "\(pane ?? self.pane)-\(i)", role: i.isMultiple(of: 2) ? .user : .assistant,
                    text: "row \(i): " + String(repeating: "a long enough line to wrap across the chat column ", count: 2 + i % 4), ts: Double(1_000 + i))
    }

    private func host(_ store: AppStore, tab: Tab = Tab()) throws -> (NSView, NSScrollView) {
        let host = NSHostingView(rootView: Host(tab: tab).environment(store).frame(width: size.width, height: size.height))
        _ = TestWindow.make(host: host, size: size)
        settle(host, 1)
        return (host, try scrollView(host))
    }

    private func settle(_ host: NSView, _ seconds: Double = 0.4) {
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
        host.layoutSubtreeIfNeeded()
    }

    private func all(_ v: NSView) -> [NSView] { v.subviews + v.subviews.flatMap(all) }

    private func scrollView(_ host: NSView) throws -> NSScrollView {
        try XCTUnwrap(all(host).compactMap { $0 as? NSScrollView }.max { $0.frame.height < $1.frame.height })
    }

    private func fromEnd(_ s: NSScrollView) -> CGFloat {
        (s.documentView?.frame.height ?? 0) - (s.contentView.bounds.origin.y + s.contentView.bounds.height)
    }

    private func scroll(_ s: NSScrollView, up points: CGFloat) {
        s.contentView.scroll(to: NSPoint(x: 0, y: max(0, s.contentView.bounds.origin.y - points)))
        s.reflectScrolledClipView(s.contentView)
    }

    /// The message drawn near the middle of the window: its "row 12:", and how far down it starts.
    private func rowInTheMiddle(_ host: NSView) throws -> (String, CGFloat) {
        let rows = all(host).compactMap { $0 as? ChatNSTextView }.filter { $0.string.hasPrefix("row ") }.map { v -> (String, CGFloat) in
            let r = v.convert(v.bounds, to: nil)
            return (String(v.string.prefix { $0 != ":" }) + ":", size.height - r.maxY)
        }
        return try XCTUnwrap(rows.filter { $0.1 > 60 && $0.1 < 450 }.min { abs($0.1 - 200) < abs($1.1 - 200) })
    }

    private func top(of text: String, in host: NSView) throws -> CGFloat {
        let v = try XCTUnwrap(all(host).compactMap { $0 as? ChatNSTextView }.first { $0.string.hasPrefix(text) }, "the row is gone: \(text)")
        return size.height - v.convert(v.bounds, to: nil).maxY
    }

    /// Reported as "the chat yanks me down": your message comes back from the server after you scrolled up.
    func testTheEchoOfYourMessageDoesNotPullYouDown() throws {
        let store = AppStore(demo: true)
        store.merge((0..<80).map { msg($0) }, into: pane)
        let (view, scroller) = try host(store)
        store.send("what is next?", to: pane, showIn: pane)
        settle(view, 0.5)
        XCTAssertLessThan(abs(fromEnd(scroller)), 5, "the send is at the end")
        scroll(scroller, up: 1_500)
        settle(view, 0.3)
        let (row, y) = try rowInTheMiddle(view)
        store.merge([ChatMessage(id: "server-1", role: .user, text: "what is next?", ts: Date().timeIntervalSince1970 * 1000)], into: pane)
        XCTAssertEqual(store.pending[pane]?.count, 0, "it is the echo")
        settle(view, 1.5)
        XCTAssertGreaterThan(fromEnd(scroller), 1_000)
        XCTAssertEqual(try top(of: row, in: view), y, accuracy: 2)
    }

    /// Past the render window each new message took a row away above the reader.
    func testNewMessagesInALongThreadLeaveWhatYouReadInPlace() throws {
        let store = AppStore(demo: true)
        store.merge((0..<400).map { msg($0) }, into: pane)
        let (view, scroller) = try host(store)
        scroll(scroller, up: 3_000)
        settle(view, 0.6)
        let (row, y) = try rowInTheMiddle(view)
        for i in 400..<412 {
            store.merge([msg(i)], into: pane)
            settle(view, 0.05)
        }
        settle(view)
        XCTAssertEqual(try top(of: row, in: view), y, accuracy: 2)
    }

    func testAnOlderPageLeavesWhatYouReadInPlace() throws {
        let store = AppStore(demo: true)
        store.merge((60..<110).map { msg($0) }, into: pane)
        let (view, scroller) = try host(store)
        scroll(scroller, up: scroller.contentView.bounds.origin.y - 700)
        settle(view, 0.6)
        let (row, y) = try rowInTheMiddle(view)
        store.merge((0..<60).map { msg($0) }, into: pane)
        settle(view, 1)
        XCTAssertEqual(try top(of: row, in: view), y, accuracy: 12, "the row you were on, not the old first one at the top")
    }

    func testAStreamingReplyIsFollowedToItsLastPoint() throws {
        let store = AppStore(demo: true)
        store.merge((0..<80).map { msg($0) }, into: pane)
        let (view, scroller) = try host(store)
        XCTAssertLessThan(abs(fromEnd(scroller)), 5, "opens on the end, not short of its padding")
        var text = "row x: "
        for _ in 0..<30 {
            text += "some more words of a reply that is still being written. "
            store.merge([ChatMessage(id: "live", role: .assistant, text: text, ts: 9_000, streaming: true)], into: pane)
            settle(view, 0.04)
        }
        settle(view)
        XCTAssertLessThan(abs(fromEnd(scroller)), 5)
    }

    /// The focus stayed in the store, so every return to the chat opened on the old message.
    func testShowInChatHappensOnce() throws {
        let store = AppStore(demo: true)
        store.merge((0..<300).map { msg($0) }, into: pane)
        store.merge((0..<80).map { msg($0, pane: "other") }, into: "other")
        let tab = Tab()
        let (view, _) = try host(store, tab: tab)
        store.chatFocus[pane] = ChatFocus(messageId: "\(pane)-101", at: 1_101)
        settle(view, 1.2)
        XCTAssertNil(store.chatFocus[pane])
        let y = try top(of: "row 101:", in: view)
        XCTAssertGreaterThan(y, 0, "the message itself, above the 120 rendered ones, not the old first row")
        XCTAssertLessThan(y, size.height - 100)
        tab.pane = "other"
        settle(view, 1)
        tab.pane = pane
        settle(view, 1)
        XCTAssertLessThan(abs(fromEnd(try scrollView(view))), 5, "back on the chat: its newest message")
    }

    /// Positions lived in the view's state: each scrolled frame evaluated the whole thread again.
    func testScrollingDoesNotEvaluateTheThreadAgain() throws {
        let store = AppStore(demo: true)
        store.merge((0..<100).map { msg($0) }, into: pane)
        let (view, scroller) = try host(store)
        scroll(scroller, up: 2_000)
        settle(view, 0.8)
        RenderProbe.reset()
        RenderProbe.enabled = true
        for _ in 0..<30 {
            scroll(scroller, up: 20)
            settle(view, 0.02)
        }
        XCTAssertLessThanOrEqual(RenderProbe.counts["chatRows"] ?? 0, 3)
    }
}
