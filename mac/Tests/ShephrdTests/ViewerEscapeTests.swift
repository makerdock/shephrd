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


    // MARK: Real events (through NSApp.sendEvent, so the monitor and hit-testing run as in the app)

    /// The loaded viewer over a focused composer field, driven by real events: Esc closes it, a click on the dark backdrop
    /// (the window's margin, and the scroll view's own empty area beside a small image) closes it, a click on the image or the
    /// caption bar does not.
    func testRealEventsEscAndBackdropClick() throws {
        let png = FileManager.default.temporaryDirectory.appendingPathComponent("viewer-\(UUID().uuidString).png")
        let img = NSImage(size: NSSize(width: 100, height: 100), flipped: false) { r in NSColor.systemTeal.setFill(); r.fill(); return true }
        let rep = try XCTUnwrap(NSBitmapImageRep(data: try XCTUnwrap(img.tiffRepresentation)))
        try XCTUnwrap(rep.representation(using: .png, properties: [:])).write(to: png)
        defer { try? FileManager.default.removeItem(at: png) }

        let store = AppStore(demo: true)
        func open() { store.mediaViewer = ChatMediaViewerState(items: [ChatMedia(src: png.path, alt: "A caption", kind: .image)], index: 0) }
        let w = TestWindow.make(ZStack {
            TextField("Message", text: .constant("draft")).frame(width: 300)
            ChatMediaViewerOverlay()
        }.environment(store), size: NSSize(width: 800, height: 600), key: true)

        func ready() {
            open()
            wait { self.all(ViewerScrollView.self, in: w).first?.documentView?.frame.width ?? 0 > 0 }
            // The loaded image takes key focus for ← → (a main-queue hop after it lands); the composer is focused after it.
            wait(0.3)
            if let field = all(NSTextField.self, in: w).first(where: \.isEditable) { w.makeFirstResponder(field) }
            wait(0.2)
        }
        NSApp.activate(ignoringOtherApps: true)
        func click(_ p: NSPoint) {
            for type in [NSEvent.EventType.leftMouseDown, .leftMouseUp] {
                let e = NSEvent.mouseEvent(with: type, location: p, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                           windowNumber: w.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!
                NSApp.sendEvent(e)
            }
            wait(0.5)
        }

        ready()
        XCTAssertTrue(w.firstResponder is NSTextView, "the composer has focus")
        NSApp.sendEvent(key(53, in: w))
        wait(0.5)
        XCTAssertNil(store.mediaViewer, "Esc through the real monitor, composer focused")

        ready()
        click(NSPoint(x: 20, y: 300))
        XCTAssertNil(store.mediaViewer, "a click in the window's margin closes it")

        ready()
        click(NSPoint(x: 150, y: 300))
        XCTAssertNil(store.mediaViewer, "a click in the scroll view's empty area beside the image closes it")

        // The scroll view's own handler, called directly: what a click in its empty area does, whatever the app's activation.
        ready()
        let scroll = try XCTUnwrap(all(ViewerScrollView.self, in: w).first)
        XCTAssertTrue(scroll.isBackground(NSPoint(x: 150, y: 300)), "beside the 100 pt image is background")
        XCTAssertFalse(scroll.isBackground(NSPoint(x: 400, y: 300)), "the image is not")
        var closed = 0
        scroll.onClose = { closed += 1 }
        for (p, count) in [(NSPoint(x: 150, y: 300), 1), (NSPoint(x: 400, y: 300), 1)] {
            scroll.mouseDown(with: NSEvent.mouseEvent(with: .leftMouseDown, location: p, modifierFlags: [], timestamp: 0,
                windowNumber: w.windowNumber, context: nil, eventNumber: 0, clickCount: 1, pressure: 1)!)
            XCTAssertEqual(closed, count)
        }

        ready()
        click(NSPoint(x: 400, y: 300))
        XCTAssertNotNil(store.mediaViewer, "a click on the image does not")

        click(NSPoint(x: 400, y: 30))
        XCTAssertNotNil(store.mediaViewer, "a click on the caption bar does not")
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
