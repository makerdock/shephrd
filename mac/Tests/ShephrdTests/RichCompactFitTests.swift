import SwiftUI
import XCTest
@testable import Shephrd

/// #172 follow-up: a rich block wider than the lane stays inside it. `RichHScroll` (tables, code) takes the width it is
/// offered, also in off-screen renders, where it clips instead of scrolling; before, the render's clip frame grew to the
/// content's width and widened the whole 380 pt side chat transcript.
@MainActor
final class RichCompactFitTests: XCTestCase {
    private func size<V: View>(_ view: V, width: CGFloat) -> CGSize {
        NSHostingController(rootView: view).sizeThatFits(in: CGSize(width: width, height: 10_000))
    }

    func testAWideScrollerTakesTheOfferedWidthOffScreen() {
        let wide = RichHScroll { Color.red.frame(width: 900, height: 10) }
        XCTAssertEqual(size(wide.environment(\.renderingSnapshot, true), width: 352).width, 352, accuracy: 0.5)
        XCTAssertEqual(size(wide.environment(\.renderingSnapshot, true).environment(\.chatStyle, .compact), width: 352).width, 352, accuracy: 0.5)
    }

    func testAWideTableFitsTheCompactLane() throws {
        let messages = SideChatSnapshot.wideTableMessages()
        let segments = try XCTUnwrap(messages.last?.rich)
        let table = try XCTUnwrap(segments.lazy.compactMap { seg -> UiTableProps? in
            guard case .ui(let nodes, _) = seg else { return nil }
            return nodes.lazy.compactMap { if case .table(let p) = $0 { return p } else { return nil } }.first
        }.first)
        XCTAssertGreaterThan(RichTableLayout(table).widths.reduce(0, +), 352, "the fixture is wider than the lane")
        let view = RichTableView(props: table).environment(\.renderingSnapshot, true).environment(\.chatStyle, .compact)
        XCTAssertLessThanOrEqual(size(view, width: 352).width, 352.5)
    }
}
