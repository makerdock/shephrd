import AppKit
import Observation
import SwiftUI
import XCTest
@testable import Shephrd

/// Switching tabs lands the chat on its newest message. RootView switches Project tabs (and Workspaces, and a tab's
/// Lead / Worker chats) by handing the same `ChatView` a new `paneId`: before the fix the scroll view and its follow
/// state were the previous chat's, so the new chat opened wherever the old one had been scrolled to.
@MainActor
final class ChatTabSwitchTests: XCTestCase {
    @Observable final class Tab { var pane = "tab-a" }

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

    /// Lets SwiftUI's follow-up work (onAppear, onChange, tasks, scroll anchoring) run.
    private func settle(_ host: NSView, _ seconds: Double = 0.6) {
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(seconds))
        host.layoutSubtreeIfNeeded()
    }

    /// Points between the end of the transcript and the bottom of what the chat shows.
    private func distanceFromEnd(_ scroll: NSScrollView) -> CGFloat {
        let doc = scroll.documentView?.frame.height ?? 0
        let clip = scroll.contentView.bounds
        return doc - (clip.origin.y + clip.height)
    }

    func testSwitchingTabsLandsTheNewChatAtItsNewestMessage() throws {
        let store = AppStore(demo: true)
        store.merge(transcript("tab-a", count: 80), into: "tab-a")
        store.merge(transcript("tab-b", count: 80), into: "tab-b")
        let tab = Tab()
        struct Host: View {
            var tab: Tab
            // The way RootView shows a tab: one structural position, a new pane per tab.
            var body: some View { ChatView(paneId: tab.pane, orchestrator: nil, placeholder: "Ask", hint: "") }
        }
        let size = NSSize(width: 820, height: 640)
        let host = NSHostingView(rootView: Host(tab: tab).environment(store).frame(width: size.width, height: size.height))
        _ = TestWindow.make(host: host, size: size)
        settle(host, 1)

        let scroll = try XCTUnwrap(allSubviews(host).compactMap { $0 as? NSScrollView }.max { $0.frame.height < $1.frame.height })
        XCTAssertLessThan(distanceFromEnd(scroll), 40, "chat A opens at its end")

        // Read the top of chat A, then switch tabs.
        scroll.contentView.scroll(to: .zero)
        scroll.reflectScrolledClipView(scroll.contentView)
        settle(host, 0.3)
        XCTAssertGreaterThan(distanceFromEnd(scroll), 1_000, "chat A scrolled up")
        // And it stays there: nothing queued (a pin, the bottom anchor) pulls the reader back down (#312).
        settle(host, 1)
        XCTAssertGreaterThan(distanceFromEnd(scroll), 1_000, "chat A stays scrolled up")

        tab.pane = "tab-b"
        settle(host, 1)
        let b = try XCTUnwrap(allSubviews(host).compactMap { $0 as? NSScrollView }.max { $0.frame.height < $1.frame.height })
        XCTAssertLessThan(distanceFromEnd(b), 40, "chat B must open at its newest message, not where chat A was")

        // And back: A lands at its end too, not where it was left.
        tab.pane = "tab-a"
        settle(host, 1)
        let a = try XCTUnwrap(allSubviews(host).compactMap { $0 as? NSScrollView }.max { $0.frame.height < $1.frame.height })
        XCTAssertLessThan(distanceFromEnd(a), 40, "back on chat A: at its newest message")

        // Within one chat nothing changes: scrolled up by hand, a new reply doesn't pull you down.
        // A point above zero, so the wheel-up event can really move the scroll view like a hand scroll does.
        a.contentView.scroll(to: NSPoint(x: 0, y: 50))
        a.reflectScrolledClipView(a.contentView)
        a.scrollWheel(with: try XCTUnwrap(NSEvent(cgEvent: try XCTUnwrap(
            CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: 40, wheel2: 0, wheel3: 0)))))
        settle(host, 0.3)
        let before = a.contentView.bounds.origin.y
        store.merge([ChatMessage(id: "tab-a-new", role: .assistant, text: "A new reply.", ts: 9_999, tools: nil, prUrl: nil)], into: "tab-a")
        settle(host, 0.6)
        XCTAssertGreaterThan(distanceFromEnd(a), 1_000, "scrolled up: a new reply leaves you where you were reading")
        XCTAssertEqual(a.contentView.bounds.origin.y, before, accuracy: 2)
    }

    private func allSubviews(_ v: NSView) -> [NSView] { v.subviews + v.subviews.flatMap(allSubviews) }
}
