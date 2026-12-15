import AppKit
import Observation
import SwiftUI
import XCTest
@testable import Shephrd

/// Selection and copy over chips give readable text: each chip copies as its label.
final class ChatTextCopyTests: XCTestCase {
    func testChipsCopyAsTheirLabels() {
        let chip = ChatChip(label: "Watcher Guru hourly feed source", url: URL(string: "shephrd://orchestrator/wH:tCC")!, style: .session(nil))
        let pr = ChatChip(label: "#2,532 · Fix share sheet", url: URL(string: "shephrd://pr")!, style: .pr(.open), prURL: "https://github.com/a/b/pull/2532")
        let s = NSMutableAttributedString(string: "Sent to ")
        s.append(NSAttributedString(string: "\u{FFFC}", attributes: [.attachment: ChipAttachment(chip: chip, size: 14.5)]))
        s.append(NSAttributedString(string: ": it opened "))
        s.append(NSAttributedString(string: "\u{FFFC}", attributes: [.attachment: ChipAttachment(chip: pr, size: 14.5)]))
        s.append(NSAttributedString(string: "."))
        XCTAssertEqual(ChatNSTextView.plain(s), "Sent to Watcher Guru hourly feed source: it opened #2,532 · Fix share sheet.")
    }

    func testASelectionIsKeptWhileItsWordsAreUnchanged() {
        let range = [NSRange(location: 0, length: 5)]
        XCTAssertTrue(ChatTextView.keepsSelection(range, from: "Hello wor", to: "Hello world, more"))
        XCTAssertFalse(ChatTextView.keepsSelection(range, from: "Hello", to: "Help!"))
        XCTAssertFalse(ChatTextView.keepsSelection(range, from: "Hello", to: "Hel"))
        XCTAssertFalse(ChatTextView.keepsSelection([NSRange(location: 3, length: 0)], from: "Hello", to: "Hello"), "a caret is no selection")
    }
}

/// A message's text view redraws for reasons of its own (the pointer leaves the message, a chip elsewhere changes): the
/// same text with a chip in it was rebuilt each time, which cleared the selection.
@MainActor
final class ChatTextSelectionTests: XCTestCase {
    @Observable final class Model { var tick = 0; var tail = "." }

    private struct Host: View {
        var model: Model
        var body: some View {
            let tick = model.tick
            ChatTextView(segments: [.text(AttributedString("Sent to ")),
                                    .chip(ChatChip(label: "Feed source", url: URL(string: "shephrd://orchestrator/x")!, style: .session(nil))),
                                    .text(AttributedString(model.tail))],
                         size: 15, color: Theme.textStrong, popoverContent: { _ in AnyView(Text("\(tick)")) })
        }
    }

    override func tearDown() {
        TestWindow.closeAll()
        super.tearDown()
    }

    private func textView(in v: NSView) -> ChatNSTextView? {
        (v as? ChatNSTextView) ?? v.subviews.lazy.compactMap { self.textView(in: $0) }.first
    }

    func testARedrawAndAGrowingReplyKeepTheSelection() throws {
        let model = Model()
        let size = NSSize(width: 400, height: 80)
        let host = NSHostingView(rootView: Host(model: model).frame(width: size.width, height: size.height))
        _ = TestWindow.make(host: host, size: size)
        func settle() { host.layoutSubtreeIfNeeded(); RunLoop.main.run(until: Date().addingTimeInterval(0.1)); host.layoutSubtreeIfNeeded() }
        settle()
        let view = try XCTUnwrap(textView(in: host))
        let selection = NSRange(location: 0, length: 6)
        view.setSelectedRange(selection)
        model.tick += 1
        settle()
        XCTAssertEqual(view.selectedRange(), selection, "an unrelated redraw")
        model.tail = ". It is working on it."
        settle()
        XCTAssertTrue(view.string.hasSuffix("working on it."))
        XCTAssertEqual(view.selectedRange(), selection, "the reply grew after it")
    }
}
