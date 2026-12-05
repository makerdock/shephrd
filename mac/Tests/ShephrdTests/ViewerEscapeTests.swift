import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// Esc closes the full-size image viewer (ChatMediaViews.swift `ViewerEscape`) wherever key focus is: before, with the
/// image still loading (always a moment on a remote server) or the composer's field still focused, Esc went to the
/// field and the viewer stayed open.
@MainActor
final class ViewerEscapeTests: XCTestCase {
    override func tearDown() {
        TestWindow.closeAll()
        super.tearDown()
    }

    /// A chat's composer field focused under the open viewer, whose image never loads: Esc closes it, and only it.
    func testEscClosesTheViewerWhileTheFieldUnderItHasFocus() throws {
        let store = AppStore(demo: true)
        store.mediaViewer = ChatMediaViewerState(items: [ChatMedia(src: "/nowhere/\(UUID().uuidString).png", alt: "", kind: .image)], index: 0)
        let w = TestWindow.make(ZStack {
            TextField("Message", text: .constant("draft")).frame(width: 300)
            ChatMediaViewerOverlay()
        }.environment(store), size: NSSize(width: 600, height: 400), key: true)
        wait { !self.escapes(in: w).isEmpty }
        if let field = all(NSTextField.self, in: w).first(where: \.isEditable) { w.makeFirstResponder(field) }
        wait(0.1)
        XCTAssertTrue(w.firstResponder is NSTextView, "the field has focus, as the composer keeps it")
        let catcher = try XCTUnwrap(escapes(in: w).first)

        XCTAssertNotNil(catcher.handle(key(36, in: w)), "Return is not ours")
        XCTAssertNotNil(store.mediaViewer)
        XCTAssertNotNil(catcher.handle(key(53, in: nil)), "another window's Esc")
        XCTAssertNotNil(store.mediaViewer)
        XCTAssertNil(catcher.handle(key(53, in: w)), "swallowed: the field never sees it")
        XCTAssertNil(store.mediaViewer, "closed, back to the chat")
        wait { self.escapes(in: w).isEmpty }
        XCTAssertTrue(w.firstResponder is NSTextView, "focus is still in the chat")
    }

    func testOneMonitorWhileInAWindow() {
        let v = ViewerEscapeView()
        XCTAssertFalse(v.isWatching)
        let host = NSView()
        let w = TestWindow.make(host: host, size: NSSize(width: 100, height: 100))
        host.addSubview(v)
        XCTAssertTrue(v.isWatching)
        v.removeFromSuperview()
        XCTAssertFalse(v.isWatching)
        w.contentView = nil
    }

    // MARK: Helpers

    private func key(_ code: UInt16, in window: NSWindow?) -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window?.windowNumber ?? 0,
                         context: nil, characters: code == 53 ? "\u{1b}" : "\r", charactersIgnoringModifiers: code == 53 ? "\u{1b}" : "\r",
                         isARepeat: false, keyCode: code)!
    }

    private func escapes(in w: NSWindow) -> [ViewerEscapeView] { all(ViewerEscapeView.self, in: w) }

    private func all<T: NSView>(_ type: T.Type, in window: NSWindow) -> [T] {
        func walk(_ v: NSView) -> [T] { ((v as? T).map { [$0] } ?? []) + v.subviews.flatMap(walk) }
        return window.contentView.map(walk) ?? []
    }

    private func wait(_ seconds: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }

    private func wait(upTo: TimeInterval = 5, until done: () -> Bool) {
        let end = Date().addingTimeInterval(upTo)
        while !done() && Date() < end { wait(0.02) }
        XCTAssertTrue(done(), "timed out")
    }
}
