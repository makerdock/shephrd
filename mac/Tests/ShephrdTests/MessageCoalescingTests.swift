import Observation
import XCTest
@testable import Shephrd

/// An agent streaming a reply sends one `messages` event per token. Applied one by one, each rebuilt the thread and
/// redrew the chat (the main-thread hangs). The live stream now holds them and applies the last version of each message
/// at most every `AppStore.messageFlushInterval`.
@MainActor
final class MessageCoalescingTests: XCTestCase {
    private func event(_ pane: String, _ id: String, _ text: String, ts: Double = 10, role: String = "assistant") -> Data {
        try! JSONSerialization.data(withJSONObject: ["type": "messages", "paneIds": [pane], "sessionId": "s",
                                                     "messages": [["id": id, "role": role, "text": text, "ts": ts]]])
    }

    func testAStreamedReplyIsAppliedAFewTimesNotPerToken() async {
        let store = AppStore(demo: true)
        var text = ""
        for i in 0..<200 {
            text += "t\(i) "
            store.receive(event("main", "live", text), coalescing: true)
        }
        XCTAssertLessThanOrEqual(store.mergeCount, 2, "every token merged the thread")
        try? await Task.sleep(nanoseconds: 300_000_000)
        XCTAssertEqual(store.transcripts["main"]?.last?.text, text, "the last version wins")
        XCTAssertEqual(store.transcripts["main"]?.count, 1)
    }

    func testAnotherEventAppliesTheHeldMessagesFirst() {
        let store = AppStore(demo: true)
        store.receive(event("main", "a", "first", ts: 1), coalescing: true)   // applies at once (quiet before it)
        store.receive(event("main", "b", "second", ts: 2), coalescing: true)  // held
        XCTAssertEqual(store.transcripts["main"]?.map(\.id), ["a"])
        store.receive(try! JSONSerialization.data(withJSONObject: ["type": "load", "load": ["bogus": 1]]), coalescing: true)
        XCTAssertEqual(store.transcripts["main"]?.map(\.id), ["a", "b"], "order is kept across event types")
    }

    func testWithoutCoalescingEveryEventAppliesAtOnce() {
        let store = AppStore(demo: true)
        store.receive(event("main", "a", "1", ts: 1))
        store.receive(event("main", "a", "12", ts: 1))
        XCTAssertEqual(store.transcripts["main"]?.first?.text, "12")
    }

    // MARK: merge

    private func msg(_ id: String, _ text: String, ts: Double) -> ChatMessage {
        ChatMessage(id: id, role: .assistant, text: text, ts: ts, tools: nil, prUrl: nil)
    }

    func testMergeEditsTheLastMessageAndAppendsInPlace() {
        let store = AppStore(demo: true)
        store.merge((0..<50).map { msg("m\($0)", "x", ts: Double($0)) }, into: "p")
        store.merge([msg("m49", "xy", ts: 49), msg("n", "new", ts: 60)], into: "p")
        XCTAssertEqual(store.transcripts["p"]?.count, 51)
        XCTAssertEqual(store.transcripts["p"]?[49].text, "xy")
        XCTAssertEqual(store.transcripts["p"]?.last?.id, "n")
    }

    func testMergeStillSortsAnOlderMessageIntoPlace() {
        let store = AppStore(demo: true)
        store.merge([msg("a", "1", ts: 10), msg("c", "3", ts: 30)], into: "p")
        store.merge([msg("b", "2", ts: 20)], into: "p")
        XCTAssertEqual(store.transcripts["p"]?.map(\.id), ["a", "b", "c"])
    }

    func testAnUnchangedMessageDoesNotNotify() {
        let store = AppStore(demo: true)
        store.merge([msg("a", "1", ts: 10)], into: "p")
        var fired = false
        withObservationTracking { _ = store.transcripts } onChange: { fired = true }
        store.merge([msg("a", "1", ts: 10)], into: "p")
        XCTAssertFalse(fired)
    }
}

/// The hang watchdog (`HangWatchdog.swift`): what a log line names.
@MainActor
final class HangWatchdogTests: XCTestCase {
    func testTheStoreNamesTheEventItIsApplying() {
        let store = AppStore(demo: true)
        store.receive(try! JSONSerialization.data(withJSONObject: ["type": "load", "load": ["bogus": 1]]))
        XCTAssertEqual(HangWatchdog.lastEvent, "load")
    }

    func testAViewThatReportsIsNamed() {
        RenderProbe.hit("probe-view")
        XCTAssertEqual(HangWatchdog.lastView, HangWatchdog.isEnabled ? "probe-view" : HangWatchdog.lastView)
    }
}
