import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// The Needs-you card's media strip (CardMediaStrip.swift): same-height tiles sized by aspect, and a trackpad swipe
/// that scrolls the strip sideways without moving the page it sits in.
@MainActor
final class CardMediaStripTests: XCTestCase {
    func testStripTilesShareTheHeightAndFollowTheAspect() {
        let tall = MediaLayout.stripSize(pixels: CGSize(width: 1206, height: 2622))
        let wide = MediaLayout.stripSize(pixels: CGSize(width: 1600, height: 1000))
        let unknown = MediaLayout.stripSize(pixels: nil)
        XCTAssertEqual([tall.height, wide.height, unknown.height], Array(repeating: MediaLayout.stripHeight, count: 3))
        XCTAssertEqual(tall.width, (MediaLayout.stripHeight * 1206 / 2622).rounded())
        // Capped so the next tile always peeks in at the card's edge.
        XCTAssertEqual(wide.width, MediaLayout.stripMaxWidth)
        XCTAssertEqual(unknown.width, MediaLayout.stripMaxWidth)
        XCTAssertEqual(MediaLayout.stripSize(pixels: CGSize(width: 100, height: 4000)).width, MediaLayout.stripMinWidth)
    }

    /// The strip grows with the card lane, within bounds, and its width cap grows with it.
    func testStripHeightFollowsTheLane() {
        XCTAssertEqual(MediaLayout.stripHeight(lane: 200), MediaLayout.stripHeight)
        XCTAssertEqual(MediaLayout.stripHeight(lane: 390), 260)
        XCTAssertEqual(MediaLayout.stripHeight(lane: 900), MediaLayout.stripMaxHeight)
        XCTAssertEqual(MediaLayout.stripMaxWidth(for: MediaLayout.stripHeight), MediaLayout.stripMaxWidth)
        XCTAssertEqual(MediaLayout.stripSize(pixels: nil, height: 260).width, MediaLayout.stripMaxWidth(for: 260))
        // The next tile peeks in: the widest one is narrower than the lane, at the Needs-you panel's width and wider.
        for lane in stride(from: MediaLayout.cardLane, through: 600, by: 12) {
            XCTAssertLessThanOrEqual(MediaLayout.stripMaxWidth(for: MediaLayout.stripHeight(lane: lane)), lane - 20)
        }
    }

    /// A single card image fills the lane (small images too), aspect kept, capped in height.
    func testSingleCardImageFillsTheLane() {
        let lane = MediaLayout.cardLane, cap = MediaLayout.cardMaxHeight
        XCTAssertEqual(MediaLayout.size(pixels: CGSize(width: 400, height: 200), maxWidth: lane, maxHeight: cap, fill: true),
                       CGSize(width: lane, height: 162))
        // Tall: the height cap wins and the width follows the aspect.
        let tall = MediaLayout.size(pixels: CGSize(width: 1000, height: 4000), maxWidth: lane, maxHeight: cap, fill: true)
        XCTAssertEqual(tall, CGSize(width: 70, height: cap))
        XCTAssertEqual(MediaLayout.size(pixels: nil, maxWidth: lane, maxHeight: cap, fill: true), CGSize(width: lane, height: 182))
    }

    /// The measured lane shrinks to the card's real width: a single wide image starting wider than its column must not
    /// push the column out (the frame read the tile's own width back, so it stayed at the starting value).
    func testASingleImageNeverWidensItsCard() throws {
        let media = [AttentionMedia(kind: "image", url: "/tmp/shephrd-lane-test.png", caption: "Wide", width: 1600, height: 900, source: "pr")]
        // An image in the cache, or a file that isn't there draws its one-line placeholder instead of the tile.
        ChatMediaCache.shared.seed(NSImage(size: NSSize(width: 16, height: 9)), for: try XCTUnwrap(ChatMedia.card(media).first))
        let column: CGFloat = MediaLayout.cardLane - 60
        var measured = CGSize.zero
        let card = CardMediaView(media: media)
            .onGeometryChange(for: CGSize.self) { $0.size } action: { measured = $0 }
            .frame(width: column, height: 500, alignment: .topLeading)
            .environment(AppStore(demo: true))
        let host = NSHostingView(rootView: card)
        _ = TestWindow.make(host: host, size: NSSize(width: column, height: 500))
        defer { TestWindow.closeAll() }
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        XCTAssertEqual(measured.width, column, accuracy: 0.5)
        // The tile follows: its height (and the caption's line) is for the real width, not the starting one.
        XCTAssertEqual(measured.height, (column * 9 / 16).rounded() + 5 + MediaLayout.captionHeight, accuracy: 1)
    }

    /// A card lane (vertical) holding a strip of five phone screenshots, in a real window, fed synthetic trackpad
    /// scroll events over the strip: a sideways swipe moves only the strip, a vertical one only the lane.
    func testTrackpadScrollsTheStripNotThePage() throws {
        let media = (1...5).map { i in
            AttentionMedia(kind: "image", url: "/tmp/shephrd-strip-test-\(i).png", caption: "Shot \(i)", width: 1206, height: 2622, source: "pr")
        }
        let items = ChatMedia.card(media)
        let store = AppStore(demo: true)
        let lane = ScrollView(.vertical) {
            VStack(alignment: .leading, spacing: 12) {
                Color.gray.frame(height: 120)
                CardMediaStrip(items: items, siblings: items)
                Color.gray.frame(height: 900)
            }
            .frame(width: 320)
        }
        .frame(width: 340, height: 500)
        .environment(store)

        // Off screen and transparent (`TestWindow`): the scroll routing needs a real window, the user must not see it.
        let host = NSHostingView(rootView: lane)
        let window = TestWindow.make(host: host, size: NSSize(width: 340, height: 500))
        defer { TestWindow.closeAll() }
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))

        let scrollViews = allSubviews(host).compactMap { $0 as? NSScrollView }
        let outer = try XCTUnwrap(scrollViews.max { $0.frame.height < $1.frame.height }, "no lane scroll view")
        let inner = try XCTUnwrap(scrollViews.first { $0 !== outer && $0.documentView.map { $0.frame.width > $0.frame.height } == true },
                                  "no strip scroll view")
        // A point on the strip, in window coordinates.
        let onStrip = inner.convert(NSPoint(x: inner.bounds.midX, y: inner.bounds.midY), to: nil)

        let outerY = outer.contentView.bounds.origin.y
        swipe(window: window, at: onStrip, dx: -120, dy: 0)
        XCTAssertGreaterThan(inner.contentView.bounds.origin.x, 20, "a sideways swipe should scroll the strip")
        XCTAssertEqual(outer.contentView.bounds.origin.y, outerY, accuracy: 0.5, "a sideways swipe must not scroll the page")

        let innerX = inner.contentView.bounds.origin.x
        swipe(window: window, at: onStrip, dx: 0, dy: -120)
        XCTAssertNotEqual(outer.contentView.bounds.origin.y, outerY, "a vertical swipe over the strip should scroll the page")
        XCTAssertEqual(inner.contentView.bounds.origin.x, innerX, accuracy: 0.5, "a vertical swipe must not scroll the strip")
    }

    /// One trackpad gesture (precise deltas, began → changed × n → ended), delivered as AppKit routes a scroll event:
    /// to the view under the pointer, which passes it up its responder chain to the first scroll view that takes it.
    private func swipe(window: NSWindow, at point: NSPoint, dx: Int32, dy: Int32) {
        let steps: Int32 = 6
        guard let target = window.contentView?.hitTest(point) else { return XCTFail("nothing under the pointer") }
        func send(_ phase: CGScrollPhase, _ x: Int32, _ y: Int32) {
            guard let cg = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: y, wheel2: x, wheel3: 0) else { return }
            cg.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
            cg.setIntegerValueField(.scrollWheelEventScrollPhase, value: Int64(phase.rawValue))
            guard let e = NSEvent(cgEvent: cg) else { return }
            target.scrollWheel(with: e)
            RunLoop.main.run(until: Date().addingTimeInterval(0.02))
        }
        // As from a real trackpad, the first event already carries movement: AppKit picks the gesture's axis from it.
        send(.began, dx / steps, dy / steps)
        for _ in 1..<steps { send(.changed, dx / steps, dy / steps) }
        send(.ended, 0, 0)
        RunLoop.main.run(until: Date().addingTimeInterval(0.6))
    }

    private func allSubviews(_ v: NSView) -> [NSView] { v.subviews + v.subviews.flatMap(allSubviews) }
}
