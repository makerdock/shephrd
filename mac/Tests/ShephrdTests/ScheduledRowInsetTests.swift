import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// The Scheduled rows' inset (`scheduledRowChrome`). Regression: the rows used `.padding(.horizontal, 2)`, so the bell,
/// repeat and health-check icons sat 2 pt from the hover card's and the dividers' left edge.
@MainActor
final class ScheduledRowInsetTests: XCTestCase {
    func testIconIsInsetFromTheHoverCardOnBothSides() throws {
        // A white square stands in for the icon (left) and the time (right), on a black page, the card hovered.
        let row = HStack(spacing: 0) {
            Rectangle().fill(Color.white).frame(width: 12, height: 12)
            Spacer(minLength: 0)
            Rectangle().fill(Color.white).frame(width: 12, height: 12)
        }
        .scheduledRowChrome(hovering: true)
        .frame(width: 200)
        .background(Color.black)

        let renderer = ImageRenderer(content: row.environment(\.colorScheme, .dark))
        renderer.scale = 1
        let image = try XCTUnwrap(renderer.cgImage)
        let bitmap = NSBitmapImageRep(cgImage: image)
        let y = image.height / 2

        func brightness(_ x: Int) -> CGFloat { bitmap.colorAt(x: x, y: y)?.usingColorSpace(.deviceRGB)?.redComponent ?? 0 }
        let columns = Array(0..<image.width)
        let cardLeft = try XCTUnwrap(columns.first { brightness($0) > 0.02 }, "the hover card is drawn")
        let cardRight = try XCTUnwrap(columns.last { brightness($0) > 0.02 })
        let iconLeft = try XCTUnwrap(columns.first { brightness($0) > 0.9 }, "the icon is drawn")
        let timeRight = try XCTUnwrap(columns.last { brightness($0) > 0.9 })

        XCTAssertEqual(CGFloat(iconLeft - cardLeft), ScheduledRowStyle.inset, accuracy: 1)
        XCTAssertEqual(CGFloat(cardRight - timeRight), ScheduledRowStyle.inset, accuracy: 1)
        XCTAssertGreaterThanOrEqual(ScheduledRowStyle.inset, 10, "the icons need real room, not the old 2 pt")
    }
}
