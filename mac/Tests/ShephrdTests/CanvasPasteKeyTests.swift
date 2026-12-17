import XCTest
import AppKit
@testable import Shephrd

/// ⌘V in the canvas web view: only when it is focused and the page is ready, a fake pasteboard, nothing evaluated otherwise.
@MainActor
final class CanvasPasteKeyTests: XCTestCase {
    final class CountingSource: CanvasPasteboardSource {
        var reads = 0
        var types: [String: Data]
        init(_ types: [String: Data]) { self.types = types }
        func data(for type: String) -> Data? { reads += 1; return types[type] }
        func fileURLs() -> [URL] { [] }
    }

    static let svg = CanvasPasteboardTests.goodSVG
    func source() -> CountingSource { CountingSource(["public.svg-image": Data(Self.svg.utf8)]) }

    func key(_ chars: String, _ flags: NSEvent.ModifierFlags) -> NSEvent {
        NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: flags, timestamp: 0, windowNumber: 0, context: nil,
                         characters: chars, charactersIgnoringModifiers: chars, isARepeat: false, keyCode: 9)!
    }

    func testPasteKeyIsExactlyCommandV() {
        XCTAssertTrue(CanvasPageWebView.isPasteKey(key("v", .command)))
        XCTAssertFalse(CanvasPageWebView.isPasteKey(key("v", [.command, .shift])))
        XCTAssertFalse(CanvasPageWebView.isPasteKey(key("v", [.command, .option])))
        XCTAssertFalse(CanvasPageWebView.isPasteKey(key("v", .control)))
        XCTAssertFalse(CanvasPageWebView.isPasteKey(key("c", .command)))
        XCTAssertFalse(CanvasPageWebView.isPasteKey(key("v", [])))
    }

    func testHandlerEvaluatesThePasteScriptWhenFocusedAndReady() {
        let src = source()
        var js: [String] = []
        let taken = CanvasPasteHandler(source: src, evaluate: { js.append($0) }).handle(focused: true, ready: true)
        XCTAssertTrue(taken)
        XCTAssertEqual(js.count, 1)
        XCTAssertTrue(js[0].hasPrefix("window.shephrdCanvas && window.shephrdCanvas.paste({"))
        XCTAssertTrue(js[0].contains("\"svg\""))
    }

    func testHandlerDoesNothingAndReadsNothingWhenNotFocusedOrNotReady() {
        let src = source()
        var js: [String] = []
        let h = CanvasPasteHandler(source: src, evaluate: { js.append($0) })
        XCTAssertFalse(h.handle(focused: false, ready: true))
        XCTAssertFalse(h.handle(focused: true, ready: false))
        XCTAssertTrue(js.isEmpty)
        XCTAssertEqual(src.reads, 0)   // the pasteboard is not even touched
    }

    func testEmptyPasteboardLeavesTheKeyToThePage() {
        var js: [String] = []
        XCTAssertFalse(CanvasPasteHandler(source: CountingSource([:]), evaluate: { js.append($0) }).handle(focused: true, ready: true))
        XCTAssertTrue(js.isEmpty)
    }

    func testWebViewNotInAWindowNeverTakesTheKey() {
        let src = source()
        let web = CanvasPageWebView(frame: .zero, configuration: .init())
        web.pasteSource = src
        web.pageReady = { true }
        XCTAssertFalse(web.performKeyEquivalent(with: key("v", .command)))   // not first responder: no window at all
        XCTAssertEqual(src.reads, 0)
    }

    func testWebViewInAWindowButNotFirstResponderNeverTakesTheKey() {
        let src = source()
        let win = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 200, height: 200), styleMask: [.titled], backing: .buffered, defer: true)
        win.isReleasedWhenClosed = false   // ARC owns it; the default release on close crashes the test process
        let web = CanvasPageWebView(frame: NSRect(x: 0, y: 0, width: 100, height: 100), configuration: .init())
        let other = NSTextField(frame: NSRect(x: 100, y: 0, width: 80, height: 20))
        win.contentView?.addSubview(web); win.contentView?.addSubview(other)
        web.pasteSource = src
        web.pageReady = { true }
        XCTAssertTrue(win.makeFirstResponder(other))
        XCTAssertFalse(web.performKeyEquivalent(with: key("v", .command)))
        XCTAssertEqual(src.reads, 0)
        XCTAssertTrue(win.makeFirstResponder(web))
        XCTAssertTrue(web.performKeyEquivalent(with: key("v", .command)))   // focused: taken (the JS goes to the real page)
        XCTAssertGreaterThan(src.reads, 0)
        win.close()
    }

    func testFocusedAndReadyWebViewTakesTheKeyOnlyForCommandV() {
        let src = source()
        let web = CanvasPageWebView(frame: .zero, configuration: .init())
        web.pasteSource = src; web.pageReady = { true }; web.isFocused = { true }
        XCTAssertFalse(web.performKeyEquivalent(with: key("v", [.command, .shift])))
        XCTAssertEqual(src.reads, 0)
        XCTAssertTrue(web.performKeyEquivalent(with: key("v", .command)))
        web.pageReady = { false }
        src.reads = 0
        XCTAssertFalse(web.performKeyEquivalent(with: key("v", .command)))
        XCTAssertEqual(src.reads, 0)
    }
}
