import XCTest
@testable import Shephrd

/// The Overview's masonry grid (`MasonryLayout`): how many columns a width gets, and where each card goes.
final class MasonryLayoutTests: XCTestCase {
    func testColumnCountFollowsWidth() {
        func count(_ w: CGFloat, max: Int = 4) -> Int {
            MasonryLayout.columnCount(width: w, minColumnWidth: 360, maxColumns: max, spacing: 18)
        }
        XCTAssertEqual(count(300), 1, "narrower than one column still gets one")
        XCTAssertEqual(count(737), 1)
        XCTAssertEqual(count(738), 2, "two columns of 360 and one gap")
        XCTAssertEqual(count(1116), 3)
        XCTAssertEqual(count(5000), 4, "capped at maxColumns")
        XCTAssertEqual(count(5000, max: 2), 2)
        XCTAssertEqual(count(.infinity), 1)
        XCTAssertEqual(count(0), 1)
    }

    func testEachCardGoesIntoTheShortestColumn() {
        // Tall, short, short, short over two columns: the short cards stack under the short one, not the tall one.
        let packed = MasonryLayout.pack(heights: [300, 100, 100, 100], columns: 2, rowSpacing: 10)
        XCTAssertEqual(packed.slots.map { $0.column }, [0, 1, 1, 1])
        XCTAssertEqual(packed.slots.map { $0.y }, [0, 0, 110, 220] as [CGFloat])
        XCTAssertEqual(packed.height, 320, "the tallest column, with no trailing gap")
    }

    func testFirstRowReadsLeftToRight() {
        let packed = MasonryLayout.pack(heights: [50, 80, 20, 40], columns: 3, rowSpacing: 0)
        XCTAssertEqual(packed.slots.prefix(3).map { $0.column }, [0, 1, 2], "ties go to the leftmost column")
        XCTAssertEqual(packed.slots[3].column, 2, "then the shortest one")
    }

    func testNoGapsWithinAColumn() {
        let heights: [CGFloat] = [120, 40, 260, 90, 30, 200, 70]
        let spacing: CGFloat = 18
        let packed = MasonryLayout.pack(heights: heights, columns: 3, rowSpacing: spacing)
        for c in 0..<3 {
            let cards = packed.slots.indices.filter { packed.slots[$0].column == c }
            var y: CGFloat = 0
            for i in cards {
                XCTAssertEqual(packed.slots[i].y, y, "card \(i) sits right under the one above it")
                y += heights[i] + spacing
            }
        }
    }

    func testEmpty() {
        let packed = MasonryLayout.pack(heights: [], columns: 3, rowSpacing: 18)
        XCTAssertTrue(packed.slots.isEmpty)
        XCTAssertEqual(packed.height, 0)
    }
}
