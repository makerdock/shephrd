import AppKit
import SwiftUI
import XCTest
@testable import Shephrd

/// The "Open board" icon on a Needs-you card steps aside while the merge confirm is open and comes back when it closes.
@MainActor
final class OpenBoardButtonTests: XCTestCase {
    override func tearDown() { TestWindow.closeAll() }

    func testShowsOnlyWhileTheConfirmIsClosed() {
        XCTAssertTrue(OpenBoardButton.shows(mergeArmed: false))
        XCTAssertFalse(OpenBoardButton.shows(mergeArmed: true))
    }

    /// Where the card's `armed` flag lands, and what the footer would do with it.
    @MainActor private final class Seen { var armed = true; var changes = 0 }

    /// The merge confirm as the card embeds it: `MergeControl` on a shared `armed` flag. Esc is its own Cancel key, so a
    /// real key press runs the same path the Cancel button does (`armed = false`), and the footer's rule then shows the icon.
    private struct Probe: View {
        var item: AttentionItem
        var seen: Seen
        @State private var armed = true

        var body: some View {
            HStack {
                MergeControl(item: item, label: "#99999", detail: "x", armed: $armed)
                if OpenBoardButton.shows(mergeArmed: armed) { Text("icon") }
            }
            .onChange(of: armed) { _, now in seen.armed = now; seen.changes += 1 }
        }
    }

    func testTheIconComesBackWhenTheConfirmIsCancelled() async throws {
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        let item = try XCTUnwrap(store.attentionItems("wA").first { $0.kind == .pr && $0.actions.contains("merge") })
        let seen = Seen()
        let host = NSHostingView(rootView: Probe(item: item, seen: seen).environment(store))
        let window = TestWindow.make(host: host, size: NSSize(width: 420, height: 120), key: true)
        try await Task.sleep(for: .milliseconds(400))
        XCTAssertFalse(OpenBoardButton.shows(mergeArmed: seen.armed), "armed: the icon steps aside")
        let esc = try XCTUnwrap(NSEvent.keyEvent(with: .keyDown, location: .zero, modifierFlags: [], timestamp: 0, windowNumber: window.windowNumber,
                                                 context: nil, characters: "\u{1b}", charactersIgnoringModifiers: "\u{1b}", isARepeat: false, keyCode: 53))
        window.sendEvent(esc)
        try await Task.sleep(for: .milliseconds(500))
        XCTAssertEqual(seen.changes, 1, "Esc cancelled the confirm")
        XCTAssertTrue(OpenBoardButton.shows(mergeArmed: seen.armed), "cancelled: the icon is back")
    }
}
