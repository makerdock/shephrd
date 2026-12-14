import AppKit
import XCTest
@testable import Shephrd

/// The full-size viewer's keys, decided by `ViewerKeys.action` (no `NSEvent` needed) and the state they step.
final class ViewerKeysTests: XCTestCase {
    private func action(_ code: UInt16, _ chars: String? = nil, _ mods: NSEvent.ModifierFlags = [], text: Bool = false, open: Bool = true) -> ViewerKeys.Action? {
        ViewerKeys.action(keyCode: code, characters: chars, modifiers: mods, textFocus: text, canOpen: open)
    }

    func testPlainKeys() {
        XCTAssertEqual(action(53), .close)
        // Arrow keys arrive with .numericPad and .function set: those are not modifiers.
        XCTAssertEqual(action(123, nil, [.numericPad, .function]), .move(-1))
        XCTAssertEqual(action(124, nil, [.numericPad, .function]), .move(1))
        XCTAssertEqual(action(115, nil, [.function]), .first)
        XCTAssertEqual(action(119, nil, [.function]), .last)
        XCTAssertEqual(action(36), .open)
        XCTAssertEqual(action(76), .open, "keypad Enter")
        XCTAssertNil(action(0, "a"))
    }

    func testReturnIsNotOursWithoutALocalFile() {
        XCTAssertNil(action(36, nil, [], open: false), "remote media: Return does nothing and passes through")
        XCTAssertNil(action(31, "o", .command, open: false))
        XCTAssertEqual(action(31, "o", .command), .open, "⌘O is Return's alias")
        XCTAssertEqual(action(53, nil, [], open: false), .close)
    }

    func testAFocusedTextFieldKeepsEverythingButEsc() {
        for code: UInt16 in [123, 124, 115, 119, 36] { XCTAssertNil(action(code, nil, [], text: true), "key \(code)") }
        XCTAssertNil(action(24, "=", .command, text: true))
        XCTAssertEqual(action(53, nil, [], text: true), .close)
    }

    func testZoomKeysNeedCommand() {
        XCTAssertEqual(action(24, "=", .command), .zoom(.in))
        XCTAssertEqual(action(24, "+", [.command, .shift]), .zoom(.in))
        XCTAssertEqual(action(27, "-", .command), .zoom(.out))
        XCTAssertEqual(action(29, "0", .command), .zoom(.fit))
        XCTAssertNil(action(29, "0"))
        XCTAssertNil(action(123, nil, .command), "⌘← is the app's, not ours")
        XCTAssertNil(action(124, nil, .option))
    }

    func testStepWrapsAndSurvivesEmptyAndSingle() {
        let items = (0..<3).map { ChatMedia(src: "/tmp/\($0).png", alt: "", kind: .image) }
        let s = ChatMediaViewerState(items: items, index: 0)
        XCTAssertEqual(s.step(-1).index, 2)
        XCTAssertEqual(s.step(2).step(1).index, 0)
        XCTAssertEqual(s.step(-s.index).index, 0, "Home")
        XCTAssertEqual(s.step(items.count - 1 - s.index).index, 2, "End")
        XCTAssertEqual(ChatMediaViewerState(items: [items[0]], index: 0).step(1).index, 0)
        XCTAssertEqual(ChatMediaViewerState(items: [], index: 0).step(1).index, 0, "no divide by zero")
    }
}
