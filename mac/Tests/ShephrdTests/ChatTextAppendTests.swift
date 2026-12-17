import AppKit
import XCTest
@testable import Shephrd

/// A streamed message extends the text already shown: only the tail is inserted. Anything else replaces it whole.
final class ChatTextAppendTests: XCTestCase {
    private func s(_ text: String, _ attrs: [NSAttributedString.Key: Any] = [:]) -> NSAttributedString {
        NSAttributedString(string: text, attributes: attrs)
    }

    func testPlainAppendReturnsTheTail() {
        let r = ChatTextView.appendedRange(from: s("Hello"), to: s("Hello, world"))
        XCTAssertEqual(r, NSRange(location: 5, length: 7))
    }

    func testSameOrShorterOrEmptyOldIsNotAnAppend() {
        XCTAssertNil(ChatTextView.appendedRange(from: s("Hello"), to: s("Hello")))
        XCTAssertNil(ChatTextView.appendedRange(from: s("Hello"), to: s("Hell")))
        XCTAssertNil(ChatTextView.appendedRange(from: s(""), to: s("Hello")))
    }

    func testRewrittenPrefixIsNotAnAppend() {
        XCTAssertNil(ChatTextView.appendedRange(from: s("Hello"), to: s("Jello there")))
    }

    func testChangedAttributesInThePrefixAreNotAnAppend() {
        // "**bo" read as plain text, then "**bold**" re-parsed with bold: the earlier run changed.
        let plain = s("bold", [.font: NSFont.systemFont(ofSize: 14)])
        let bolded = NSMutableAttributedString(string: "bold!", attributes: [.font: NSFont.boldSystemFont(ofSize: 14)])
        XCTAssertNil(ChatTextView.appendedRange(from: plain, to: bolded))
    }

    func testTailMayCarryOtherAttributes() {
        let old = s("see ")
        let new = NSMutableAttributedString(attributedString: old)
        new.append(s("link", [.link: URL(string: "https://example.com")!]))
        XCTAssertEqual(ChatTextView.appendedRange(from: old, to: new), NSRange(location: 4, length: 4))
    }
}
