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


    // MARK: Real events (through NSApp.sendEvent, so the key monitor runs as in the app)

    /// The loaded viewer over a focused composer field, Esc sent through `NSApp.sendEvent` (so the key-down monitor runs as in
    /// the app, not `handle` called by hand): it closes. The viewer's own scroll view then closes on a click beside the image
    /// and not on the image (its `mouseDown`, called directly: a click posted to the test window never reaches SwiftUI's own
    /// controls here, the × included, so the SwiftUI backdrop's tap can't be driven from a test).
    func testRealEscapeClosesTheLoadedViewerWhileTheComposerHasFocus() throws {
        let png = FileManager.default.temporaryDirectory.appendingPathComponent("viewer-\(UUID().uuidString).png")
        let img = NSImage(size: NSSize(width: 100, height: 100), flipped: false) { r in NSColor.systemTeal.setFill(); r.fill(); return true }
        let rep = try XCTUnwrap(NSBitmapImageRep(data: try XCTUnwrap(img.tiffRepresentation)))
        try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: png)
        defer { try? FileManager.default.removeItem(at: png) }

        let store = AppStore(demo: true)
        store.mediaViewer = ChatMediaViewerState(items: [ChatMedia(src: png.path, alt: "A caption", kind: .image)], index: 0)
        let w = TestWindow.make(ZStack {
            TextField("Message", text: .constant("draft")).frame(width: 300)
            ChatMediaViewerOverlay()
        }.environment(store), size: NSSize(width: 800, height: 600), key: true)
        wait { self.all(ViewerScrollView.self, in: w).first?.documentView?.frame.width ?? 0 > 0 }
        // The loaded image takes key focus for ← → (a main-queue hop after it lands); the composer is focused after it.
        wait(0.3)

        let scroll = try XCTUnwrap(all(ViewerScrollView.self, in: w).first)
        let doc = try XCTUnwrap(scroll.documentView)
        let imageRect = doc.convert(doc.bounds, to: nil)
        let box = scroll.convert(scroll.bounds, to: nil)
        let onImage = NSPoint(x: imageRect.midX, y: imageRect.midY)
        let empty = NSPoint(x: box.maxX - 4, y: box.maxY - 4)
        XCTAssertFalse(imageRect.contains(empty), "a corner of the scroll view is not the image (image at \(imageRect), view \(box))")
        var closed = 0
        scroll.onClose = { closed += 1 }
        func mouseDown(_ p: NSPoint) {
            scroll.mouseDown(with: NSEvent.mouseEvent(with: .leftMouseDown, location: p, modifierFlags: [], timestamp: 0,
                windowNumber: w.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!)
        }
        mouseDown(onImage)
        XCTAssertEqual(closed, 0, "a click on the image does not close it")
        mouseDown(empty)
        XCTAssertEqual(closed, 1, "a click in the dark area around it does")

        if let field = all(NSTextField.self, in: w).first(where: \.isEditable) { w.makeFirstResponder(field) }
        wait(0.2)
        XCTAssertTrue(w.firstResponder is NSTextView, "the composer has focus")
        NSApp.sendEvent(key(53, in: w))
        wait(0.5)
        XCTAssertNil(store.mediaViewer, "Esc through the real monitor, composer focused")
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
