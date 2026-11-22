import AppKit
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
}
