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

    private func distanceFromEnd(_ scroll: NSScrollView) -> CGFloat {
        let doc = scroll.documentView?.frame.height ?? 0
        let clip = scroll.contentView.bounds
        return doc - (clip.origin.y + clip.height)
    }

    /// Optional visual proof (`CHAT_SCROLL_SHOTS=/path` when running the focused test): the hosted chat after the echo.
    private func capture(_ host: NSView, name: String) {
        guard let dir = ProcessInfo.processInfo.environment["CHAT_SCROLL_SHOTS"] else { return }
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return }
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try? png.write(to: URL(fileURLWithPath: dir).appendingPathComponent(name))
    }

    private func scrollView(in host: NSView) -> NSScrollView? {
        allSubviews(host).compactMap { $0 as? NSScrollView }.max { $0.frame.height < $1.frame.height }
    }

    private func allSubviews(_ v: NSView) -> [NSView] { v.subviews + v.subviews.flatMap(allSubviews) }

    func testSubmittingKeepsTheChatAtItsNewestMessage() throws { try submitKeepsEnd(count: 90) }

    /// Past the chat's render window (`ChatWindow`): only the newest messages are rows, and the end is still pinned.
    func testSubmittingInAThreadLongerThanTheRenderWindowKeepsTheEnd() throws { try submitKeepsEnd(count: 400) }

    func testSubmittingJustPastTheRenderWindowKeepsTheEnd() throws { try submitKeepsEnd(count: ChatWindow.initialSize + 10) }

    private func submitKeepsEnd(count: Int) throws {
        let store = AppStore(demo: true)
        store.merge(transcript("submit-chat", count: count), into: "submit-chat")
        struct Host: View {
            var body: some View { ChatView(paneId: "submit-chat", orchestrator: nil, placeholder: "Ask", hint: "") }
        }
        let size = NSSize(width: 820, height: 640)
        let host = NSHostingView(rootView: Host().environment(store).frame(width: size.width, height: size.height))
        _ = TestWindow.make(host: host, size: size)
        settle(host, 1)
        let scroll = try XCTUnwrap(scrollView(in: host))
        XCTAssertLessThan(distanceFromEnd(scroll), 40, "the chat opens at its end")

        store.send("please keep the chat at the bottom", to: "submit-chat", showIn: "submit-chat")
        settle(host, 0.8)
        XCTAssertLessThan(distanceFromEnd(scroll), 40, "after the optimistic send settles: \(distanceFromEnd(scroll))pt from the end")

        settle(host, 1.0)
        capture(host, name: "after-submit.png")
        XCTAssertLessThan(distanceFromEnd(scroll), 40, "after the demo echo settles: \(distanceFromEnd(scroll))pt from the end")
    }
}
