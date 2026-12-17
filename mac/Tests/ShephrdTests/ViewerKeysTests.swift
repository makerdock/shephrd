import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// Esc closes the full-size image viewer (ChatMediaViews.swift `ViewerKeys`) wherever key focus is: before, with the
/// image still loading (always a moment on a remote server) or the composer's field still focused, Esc went to the
/// field and the viewer stayed open.
@MainActor
final class ViewerKeysTests: XCTestCase {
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
        let v = ViewerKeysView()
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

    private static func chars(_ code: UInt16) -> String {
        switch code {
        case 53: return "\u{1b}"
        case 123: return String(UnicodeScalar(NSLeftArrowFunctionKey)!)
        case 124: return String(UnicodeScalar(NSRightArrowFunctionKey)!)
        default: return "\r"
        }
    }

    private func key(_ code: UInt16, in window: NSWindow?) -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window?.windowNumber ?? 0,
                         context: nil, characters: Self.chars(code), charactersIgnoringModifiers: Self.chars(code),
                         isARepeat: false, keyCode: code)!
    }

    private func escapes(in w: NSWindow) -> [ViewerKeysView] { all(ViewerKeysView.self, in: w) }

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

    // MARK: ← → Esc: the mapping, the ends, the real monitor

    func testKeyMapping() {
        func a(_ code: UInt16, _ n: Int = 3, mods: NSEvent.ModifierFlags = [], typing: Bool = false) -> ViewerKeyAction? {
            ViewerKeyAction.from(keyCode: code, modifiers: mods, count: n, typing: typing)
        }
        XCTAssertEqual(a(53), .close)
        XCTAssertEqual(a(123), .move(-1))
        XCTAssertEqual(a(124), .move(1))
        XCTAssertEqual(a(53, 1), .close, "Esc closes a lone image")
        XCTAssertNil(a(123, 1), "← on a single image does nothing")
        XCTAssertNil(a(124, 1), "→ on a single image does nothing")
        XCTAssertNil(a(123, typing: true), "← moves the caret in a field")
        XCTAssertNil(a(124, typing: true))
        XCTAssertEqual(a(53, typing: true), .close, "Esc closes even from a field")
        XCTAssertNil(a(124, mods: .command), "⌘→ is not ours")
        XCTAssertNil(a(123, mods: .shift))
        XCTAssertNil(a(36), "Return")
    }

    func testStepWrapsAtBothEndsAndAloneStaysPut() {
        let m = (0..<3).map { ChatMedia(src: "/x/\($0).png", alt: "", kind: .image) }
        let s = ChatMediaViewerState(items: m, index: 0)
        XCTAssertEqual(s.step(-1).index, 2, "← from the first wraps to the last")
        XCTAssertEqual(s.step(1).index, 1)
        XCTAssertEqual(ChatMediaViewerState(items: m, index: 2).step(1).index, 0, "→ from the last wraps to the first")
        let one = ChatMediaViewerState(items: [m[0]], index: 0)
        XCTAssertEqual(one.step(1).index, 0)
        XCTAssertEqual(one.step(-1).index, 0)
    }

    func testBarActionsFoldIntoAMenuFromThree() {
        func acts(_ n: Int) -> [ViewerBarAction] { (0..<n).map { ViewerBarAction(id: "\($0)", title: "A\($0)", symbol: "circle") {} } }
        XCTAssertEqual(ViewerHeaderBar.split(acts(3)).more.count, 0)
        let s = ViewerHeaderBar.split(acts(6))
        XCTAssertEqual(s.inline.count, 2)
        XCTAssertEqual(s.more.count, 4)
        let c = ViewerHeaderBar.split(acts(2), compact: true)
        XCTAssertEqual(c.inline.count, 0, "a narrow bar folds every action into the menu")
        XCTAssertEqual(c.more.count, 2)
    }

    /// ←, → and Esc through `NSApp.sendEvent` (the real monitor) with a text field focused, then with focus on a plain view.
    func testRealArrowsStepAndEscCloses() throws {
        let store = AppStore(demo: true)
        let items = (0..<3).map { _ in ChatMedia(src: "/nowhere/\(UUID().uuidString).png", alt: "", kind: .image) }
        store.mediaViewer = ChatMediaViewerState(items: items, index: 1)
        let w = TestWindow.make(ZStack {
            TextField("Message", text: .constant("draft")).frame(width: 300)
            ChatMediaViewerOverlay()
        }.environment(store), size: NSSize(width: 600, height: 400), key: true)
        wait { !self.keysViews(in: w).isEmpty }
        // Not typing (nothing focused): → steps, ← steps back, and the keys are swallowed.
        w.makeFirstResponder(nil)
        NSApp.sendEvent(key(124, in: w)); wait(0.5)
        XCTAssertEqual(store.mediaViewer?.index, 2)
        NSApp.sendEvent(key(124, in: w)); wait(0.5)
        XCTAssertEqual(store.mediaViewer?.index, 0, "wraps")
        NSApp.sendEvent(key(123, in: w)); wait(0.5)
        XCTAssertEqual(store.mediaViewer?.index, 2, "← wraps back")
        // Typing: the arrows stay with the field.
        if let field = all(NSTextField.self, in: w).first(where: \.isEditable) { w.makeFirstResponder(field) }
        wait(0.2)
        XCTAssertTrue(w.firstResponder is NSTextView)
        NSApp.sendEvent(key(123, in: w)); wait(0.3)
        XCTAssertEqual(store.mediaViewer?.index, 2, "← in the composer moves its caret, not the viewer")
        NSApp.sendEvent(key(53, in: w)); wait(0.5)
        XCTAssertNil(store.mediaViewer)
    }

    /// Esc is handled once: a count of the monitor's calls, not two paths.
    func testEscFiresOnce() {
        let v = ViewerKeysView()
        let w = TestWindow.make(host: NSView(), size: NSSize(width: 100, height: 100))
        w.contentView?.addSubview(v)
        var closes = 0
        v.onClose = { closes += 1 }
        XCTAssertNil(v.handle(key(53, in: w)))
        XCTAssertEqual(closes, 1)
    }

    private func keysViews(in w: NSWindow) -> [ViewerKeysView] { all(ViewerKeysView.self, in: w) }
}
