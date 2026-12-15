import SwiftUI
import XCTest
@testable import Shephrd

/// Return in the composer: plain Return sends, ⇧Return and ⌥Return insert a newline.
final class ComposerReturnTests: XCTestCase {
    func testPlainReturnSends() {
        XCTAssertEqual(Composer.returnAction([]), .send)
    }

    func testShiftOrOptionReturnInsertsNewline() {
        XCTAssertEqual(Composer.returnAction(.shift), .newline)
        XCTAssertEqual(Composer.returnAction(.option), .newline)
        XCTAssertEqual(Composer.returnAction([.shift, .option]), .newline)
    }

    func testCommandReturnStillSends() {
        // ⌘Return is the send button's shortcut.
        XCTAssertEqual(Composer.returnAction(.command), .send)
    }
}

@MainActor
final class ComposerNewlineTests: XCTestCase {
    private func textView(_ text: String, cursor: Int) -> NSTextView {
        let tv = NSTextView(frame: NSRect(x: 0, y: 0, width: 300, height: 100))
        tv.string = text
        tv.setSelectedRange(NSRange(location: cursor, length: 0))
        return tv
    }

    func testShiftReturnInsertsExactlyOneNewlineAtTheCursor() {
        let tv = textView("first second", cursor: 5)
        XCTAssertTrue(Composer.insertNewline(in: tv))
        XCTAssertEqual(tv.string, "first\n second")
        XCTAssertEqual(tv.selectedRange().location, 6)
    }

    func testShiftReturnAtTheEndDoesNotRepeatTheText() {
        let tv = textView("one paragraph", cursor: 13)
        Composer.insertNewline(in: tv)
        tv.insertText("two", replacementRange: tv.selectedRange())
        XCTAssertEqual(tv.string, "one paragraph\ntwo")
    }

    func testShiftReturnReplacesASelection() {
        let tv = textView("a-b", cursor: 0)
        tv.setSelectedRange(NSRange(location: 1, length: 1))
        Composer.insertNewline(in: tv)
        XCTAssertEqual(tv.string, "a\nb")
    }

    func testNoTextViewMeansNothingHandled() {
        XCTAssertFalse(Composer.insertNewline(in: nil))
    }

    func testADraftIsNeverWrittenBackWhileTheSameChatIsBeingEdited() {
        XCTAssertNil(Composer.draftToShow(saved: "old", current: "new text", sameChat: true, editing: true))
    }

    func testADraftLoadsWhenTheChatChangesEvenWhileFocused() {
        XCTAssertEqual(Composer.draftToShow(saved: "B draft", current: "A text", sameChat: false, editing: true), "B draft")
    }

    func testAnEqualDraftIsNotSetAgain() {
        XCTAssertNil(Composer.draftToShow(saved: "same", current: "same", sameChat: false, editing: false))
    }

    func testAnUnfocusedBoxTakesTheSavedDraft() {
        XCTAssertEqual(Composer.draftToShow(saved: "kept", current: "", sameChat: true, editing: false), "kept")
    }
}
