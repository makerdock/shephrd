import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// Submitting a message must leave the chat pinned to the newest row. The send is optimistic (`pending` first, then
/// the transcript echo), so the transcript grows twice in quick succession; before the fix the first jump to the old
/// bottom won and the newly laid-out rows pushed the visible transcript upward.
@MainActor
final class ChatSubmitScrollTests: XCTestCase {
    override func tearDown() {
        TestWindow.closeAll()
        super.tearDown()
    }

    private func transcript(_ pane: String, count: Int) -> [ChatMessage] {
        (0..<count).map { i in
            ChatMessage(id: "\(pane)-\(i)", role: i.isMultiple(of: 2) ? .user : .assistant,
                        text: "\(pane) message \(i): " + String(repeating: "a long enough line to wrap across the chat column ", count: 3),
                        ts: Double(1_000 + i), tools: nil, prUrl: nil)
        }
    }

    private func settle(_ host: NSView, _ seconds: Double = 0.6) {
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
        host.layoutSubtreeIfNeeded()
    }

    /// Spins the run loop until the chat is within `bound` of its end or `limit` seconds pass: a bounded wait for layout
    /// that is slower on a busy machine, not a longer fixed one. A chat that stopped short never gets there.
    private func settleAtEnd(_ host: NSView, bound: CGFloat = 40, limit: Double = 4) {
        let deadline = Date().addingTimeInterval(limit)
        settle(host, 0.3)
        while Date() < deadline, let scroll = scrollView(in: host), distanceFromEnd(scroll) >= bound { settle(host, 0.1) }
    }

    private func distanceFromEnd(_ scroll: NSScrollView) -> CGFloat {
        let doc = scroll.documentView?.frame.height ?? 0
        let clip = scroll.contentView.bounds
        return doc - (clip.origin.y + clip.height)
    }

    /// Optional visual proof (`CHAT_SCROLL_SHOTS=/path` when running the focused test): the hosted chat after the echo.
    private func capture(_ host: NSView, name: String) {
        guard let dir = ProcessInfo.processInfo.environment["CHAT_SCROLL_SHOTS"] ?? ProcessInfo.processInfo.environment["NOMAC_OUT"] else { return }
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return }
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try? png.write(to: URL(fileURLWithPath: dir).appendingPathComponent(name))
    }

    /// Whether the hosted chat has drawn anything in its transcript area: a blank column is one colour throughout.
    private func inkedRows(_ host: NSView) -> Int {
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return 0 }
        host.cacheDisplay(in: host.bounds, to: rep)
        let w = rep.pixelsWide, h = rep.pixelsHigh
        var inked = 0
        for y in stride(from: 0, to: h, by: 2) {
            let base = rep.colorAt(x: 0, y: y)
            for x in stride(from: 0, to: w, by: 4) where rep.colorAt(x: x, y: y) != base { inked += 1; break }
        }
        return inked
    }

    private func scrollView(in host: NSView) -> NSScrollView? {
        allSubviews(host).compactMap { $0 as? NSScrollView }.max { $0.frame.height < $1.frame.height }
    }

    private func allSubviews(_ v: NSView) -> [NSView] { v.subviews + v.subviews.flatMap(allSubviews) }

    func testSubmittingKeepsTheChatAtItsNewestMessage() throws { try submitKeepsEnd(count: 90) }

    /// Past the chat's render window (`ChatWindow`): only the newest messages are rows, and the end is still pinned.
    func testSubmittingInAThreadLongerThanTheRenderWindowKeepsTheEnd() throws { try submitKeepsEnd(count: 400) }

    func testSubmittingJustPastTheRenderWindowKeepsTheEnd() throws { try submitKeepsEnd(count: ChatWindow.initialSize + 10) }

    /// The Workspace agent's chat: sending flips its status to starting, so an activity row joins the end of the stack
    /// along with the pending bubble, and the rows differ widely in height.
    func testSubmittingToTheWorkspaceAgentKeepsTheEnd() throws { try submitKeepsEnd(count: 150, pane: "agent:wA", varied: true) }
    func testSubmittingToTheWorkspaceAgentInAShortThreadKeepsTheEnd() throws { try submitKeepsEnd(count: 40, pane: "agent:wA", varied: true) }

    /// Read up first (a hand scroll away from the end, then a send): the jump back down crosses rows the lazy stack has
    /// only estimated.
    func testSubmittingAfterScrollingUpFindsTheEnd() throws { try submitKeepsEnd(count: 150, pane: "agent:wA", varied: true, scrollUp: 4000) }
    /// A short way up the jump back down glides (animated `scrollTo`) and still ends on the newest row.
    func testSubmittingAfterScrollingJustUpGlidesToTheEnd() throws { try submitKeepsEnd(count: 150, scrollUp: 300) }
    func testSubmittingAfterScrollingFarUpFindsTheEnd() throws { try submitKeepsEnd(count: 400, scrollUp: 12000) }

    /// Opening a chat of tall and short rows after another chat was open in the process: the first layout moves the lazy
    /// stack's offset and extent in separate steps, which must not read as a jump away from the end (the chat stopped
    /// following a viewport short of it, and stayed there).
    func testAChatOfVariedRowsOpensAtItsEndAfterAnotherChat() throws {
        for (pane, count) in [("submit-chat", 150), ("agent:wA", 150), ("agent:wA", 40)] {
            let store = AppStore(demo: true)
            if pane.hasPrefix("agent:") { DemoData.load(into: store) }
            var msgs = transcript(pane, count: count)
            for i in msgs.indices where i % 5 == 0 { msgs[i].text = String(repeating: "line of a long report\n\n", count: 3 + i % 17) }
            store.merge(msgs, into: pane)
            struct Host: View {
                var pane: String
                var body: some View { ChatView(paneId: pane, orchestrator: nil, placeholder: "Ask", hint: "") }
            }
            let size = NSSize(width: 820, height: 640)
            let host = NSHostingView(rootView: Host(pane: pane).environment(store).frame(width: size.width, height: size.height))
            _ = TestWindow.make(host: host, size: size)
            settleAtEnd(host)
            let scroll = try XCTUnwrap(scrollView(in: host))
            capture(host, name: "opened-\(pane.prefix(3))-\(count).png")
            XCTAssertLessThan(distanceFromEnd(scroll), 40, "\(pane) (\(count)) opens at its end")
            settle(host, 1)
            XCTAssertLessThan(distanceFromEnd(scroll), 40, "\(pane) (\(count)) stays at its end")
            TestWindow.closeAll()
        }
    }

    private func submitKeepsEnd(count: Int, pane: String = "submit-chat", varied: Bool = false, scrollUp: CGFloat = 0) throws {
        let store = AppStore(demo: true)
        if pane.hasPrefix("agent:") { DemoData.load(into: store) }
        var msgs = transcript(pane, count: count)
        if varied {
            for i in msgs.indices where i % 5 == 0 { msgs[i].text = String(repeating: "line of a long report\n\n", count: 3 + i % 17) }
        }
        store.merge(msgs, into: pane)
        struct Host: View {
            var pane: String
            var body: some View { ChatView(paneId: pane, orchestrator: nil, placeholder: "Ask", hint: "") }
        }
        let size = NSSize(width: 820, height: 640)
        let host = NSHostingView(rootView: Host(pane: pane).environment(store).frame(width: size.width, height: size.height))
        _ = TestWindow.make(host: host, size: size)
        settleAtEnd(host)
        let scroll = try XCTUnwrap(scrollView(in: host))
        capture(host, name: "opened-\(count).png")
        XCTAssertLessThan(distanceFromEnd(scroll), 40, "the chat opens at its end")

        if scrollUp > 0 {
            let y = max(0, scroll.contentView.bounds.origin.y - scrollUp)
            scroll.contentView.scroll(to: NSPoint(x: 0, y: y))
            scroll.reflectScrolledClipView(scroll.contentView)
            settle(host, 0.5)
            capture(host, name: "scrolled-up-\(count).png")
        }
        let before = inkedRows(host)
        store.send("please keep the chat at the bottom", to: pane, showIn: pane)
        // Every 40 ms for 3 s: the column must never go blank, not just be drawn once it has settled (the bug was a blank
        // column for a second or more after the send, until the next layout).
        var blankSamples = 0
        for step in 0..<75 {
            settle(host, 0.04)
            let ink = inkedRows(host)
            if ink < before / 2 { blankSamples += 1 }
            if ink < before / 2 { capture(host, name: "blank-\(pane.prefix(3))\(count)-\(Int(scrollUp))-\(step).png") }
        }
        // From the end, none. A jump down from thousands of points above may show the lazy stack's first frame before it
        // has built the rows it lands on (a few samples), never the second-long blank the bug was.
        XCTAssertLessThanOrEqual(blankSamples, scrollUp > 0 ? 3 : 0, "the transcript went blank for \(blankSamples) samples (40 ms each) after the send")
        capture(host, name: "after-submit-\(pane.prefix(3))\(count)-\(Int(scrollUp)).png")
        XCTAssertGreaterThan(distanceFromEnd(scroll), -40, "the offset is not past the end")
        XCTAssertLessThan(distanceFromEnd(scroll), 40, "after the send settles: \(distanceFromEnd(scroll))pt from the end")

        settle(host, 1.0)
        XCTAssertLessThan(distanceFromEnd(scroll), 40, "after the demo echo settles: \(distanceFromEnd(scroll))pt from the end")
    }
}
