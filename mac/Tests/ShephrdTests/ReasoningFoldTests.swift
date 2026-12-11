import SwiftUI
import XCTest
@testable import Shephrd

/// The "Thinking…" fold keeps a bounded height however long the reasoning grows (`ReasoningFold`).
@MainActor
final class ReasoningFoldTests: XCTestCase {
    private func size(_ text: String, streaming: Bool = true, width: CGFloat = 400) -> CGSize {
        let host = NSHostingView(rootView: ReasoningFold(text: text, streaming: streaming).frame(width: width))
        return host.fittingSize
    }

    private var sixLines: CGFloat { size((1...6).map { "line \($0)" }.joined(separator: "\n")).height }

    func testAStreamingFoldGrowsToItsLimitAndStaysThere() {
        XCTAssertLessThan(size("one line").height, sixLines)
        var text = ""
        for i in 1...600 {
            text += "Step \(i): check the build log for the failing job.\n"
            if i >= 6, i % 7 == 0 { XCTAssertEqual(size(text).height, sixLines, accuracy: 0.5, "after \(i) lines") }
        }
    }

    func testAnUnbrokenTokenStaysInTheBox() {
        for count in [40, 400, 4000] {
            let s = size(String(repeating: "unbroken_token_", count: count))
            XCTAssertEqual(s.height, sixLines, accuracy: 0.5)
            XCTAssertEqual(s.width, 400, accuracy: 0.5)
        }
        // Wide and narrow enough that the kept end alone must fill, or overfill, the box.
        XCTAssertEqual(size(String(repeating: "i", count: 60_000), width: 2000).height, sixLines, accuracy: 0.5)
        XCTAssertEqual(size(String(repeating: "i", count: 60_000), width: 120).height, sixLines, accuracy: 0.5)
    }

    func testAWholeFoldIsClosed() {
        let long = String(repeating: "line\n", count: 500)
        XCTAssertEqual(size(long, streaming: false).height, size("x", streaming: false).height)
        XCTAssertLessThan(size(long, streaming: false).height, size("x").height)
    }

    func testTheTailKeepsTheNewestTextAndIsBounded() {
        XCTAssertEqual(ReasoningTail("short\n\n"), ReasoningTail("short"))
        XCTAssertEqual(ReasoningTail("short").text, "short")
        XCTAssertFalse(ReasoningTail("short").cut)
        XCTAssertEqual(ReasoningTail(" \n ").text, "")
        for unit in ["word ", "x", "line\n", "日本語", "👩‍👩‍👧‍👦"] {
            let tail = ReasoningTail(String(repeating: unit, count: 20_000) + "NEWEST")
            XCTAssertTrue(tail.cut)
            XCTAssertTrue(tail.text.hasSuffix("NEWEST"))
            XCTAssertLessThanOrEqual(tail.text.utf8.count, ReasoningTail.step * 2 + 4)
            XCTAssertGreaterThanOrEqual(tail.text.utf8.count, ReasoningTail.step / 2)
        }
    }

    /// Between moves the kept text only grows at its end, so the lines on screen do not re-wrap with each chunk.
    func testTheTailsStartHoldsStillBetweenMoves() {
        var text = String(repeating: "word ", count: 2000)
        var moves = 0
        for _ in 0..<800 {
            let before = ReasoningTail(text).text
            text += "chunk "
            if !ReasoningTail(text).text.hasPrefix(before) { moves += 1 }
        }
        XCTAssertLessThanOrEqual(moves, 2)
    }
}
