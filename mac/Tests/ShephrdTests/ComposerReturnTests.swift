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
