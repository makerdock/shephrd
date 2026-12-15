import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// The confirmation's scrolling text (`ReadToEnd`): text that fits is read at once, longer text only once its end was shown.
@MainActor
final class ReadToEndTests: XCTestCase {
    override func tearDown() { TestWindow.closeAll() }

    private final class Flag { var value = false }

    private func reached(_ text: String) -> Bool {
        let flag = Flag()
        let view = ReadToEnd(reached: Binding(get: { flag.value }, set: { flag.value = $0 })) {
            Text(verbatim: text).frame(maxWidth: .infinity, alignment: .leading)
        }
        .frame(width: 300, height: 200)
        let window = TestWindow.make(view, size: NSSize(width: 300, height: 200))
        RunLoop.main.run(until: Date().addingTimeInterval(1))
        window.contentView?.layoutSubtreeIfNeeded()
        return flag.value
    }

    func testOnlyTextThatFitsIsReadAtOnce() {
        XCTAssertTrue(reached("ship it"))
        XCTAssertFalse(reached((1...200).map { "line \($0)" }.joined(separator: "\n")))
    }

    func testTheEndCountsOnlyOnceMeasuredAndInView() {
        XCTAssertFalse(ReadToEndRule.atEnd(endY: nil, viewport: 200))
        XCTAssertFalse(ReadToEndRule.atEnd(endY: 0, viewport: 0))
        XCTAssertFalse(ReadToEndRule.atEnd(endY: 900, viewport: 200))
        XCTAssertTrue(ReadToEndRule.atEnd(endY: 200, viewport: 200))
        XCTAssertTrue(ReadToEndRule.atEnd(endY: 40, viewport: 200))
    }
}
