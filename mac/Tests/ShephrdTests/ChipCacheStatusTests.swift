import XCTest
@testable import Shephrd

/// A Project's status flipping (working ↔ needs you ↔ idle, many times an hour) changed the chip context, which cleared
/// every message's cached segments: each visible message's markdown was parsed again on the next draw. The parse
/// (`AttributedString(markdown:)` and the reference scan) doesn't depend on the context, so it is cached on its own.
@MainActor
final class ChipCacheStatusTests: XCTestCase {
    private func text(_ i: Int) -> String {
        "Message \(i): **bold** and `code` with a [link](https://example.com/\(i)), PR #\(i % 400 + 1), (wA:share) and ~/code/x/routes.ts:\(i). "
            + String(repeating: "Lorem ipsum dolor sit amet, consectetur adipiscing elit. ", count: 6 + i % 9)
    }

    private func flipStatus(_ store: AppStore, to status: AgentStatus) {
        var s = store.state!
        s.workspaces[0].orchestrators[0].status = status
        s.workspaces[0].orchestrators[0].needsYou = status == .blocked
        store.state = s
        store.trackChips()
    }

    func testAStatusFlipReusesTheParsedMarkdown() {
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        let texts = (0..<300).map(text)
        for t in texts { _ = store.chatSegments(t) }
        let parsedBefore = store.markdownParses
        let epoch = store.chipEpoch
        flipStatus(store, to: .blocked)
        XCTAssertNotEqual(store.chipEpoch, epoch, "a chip's status dot changed, so chat text redraws")
        for t in texts { _ = store.chatSegments(t) }
        XCTAssertEqual(store.markdownParses, parsedBefore, "re-resolving chips after a status flip parsed the markdown again")
    }

    func testBenchmarkStatusFlipRedraw() {
        let store = AppStore(demo: true)
        DemoData.load(into: store)
        let texts = (0..<300).map(text)
        var cold = 0.0, warm = 0.0
        let t0 = ContinuousClock.now
        for t in texts { _ = store.chatSegments(t) }
        cold = Double((ContinuousClock.now - t0).components.attoseconds) / 1e15
        var ms: [Double] = []
        for i in 0..<20 {
            flipStatus(store, to: i % 2 == 0 ? .blocked : .working)
            let t1 = ContinuousClock.now
            for t in texts { _ = store.chatSegments(t) }
            let d = ContinuousClock.now - t1
            ms.append(Double(d.components.seconds) * 1000 + Double(d.components.attoseconds) / 1e15)
        }
        warm = ms.reduce(0, +) / Double(ms.count)
        fputs(String(format: "STRESS chips: 300 messages cold=%.1fms, redraw after a status flip avg=%.1fms\n", cold, warm), stderr)
    }
}
