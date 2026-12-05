import Observation
import XCTest
@testable import Shephrd

/// A chat's rows are re-evaluated by whatever it reads from the store, and `transcripts` / `pending` are single observed
/// properties for every pane. Another pane's message (a Worker, the side chat) must not write `pending` when nothing
/// there changed: each write re-evaluated every open chat's lazy transcript (the macOS hang report's layout loop).
@MainActor
final class TranscriptInvalidationTests: XCTestCase {
    private func msg(_ id: String, _ text: String = "x", role: ChatRole = .assistant) -> ChatMessage {
        ChatMessage(id: id, role: role, text: text, ts: 1, tools: nil, prUrl: nil)
    }

    func testAMessageInAnotherPaneDoesNotWritePending() {
        let store = AppStore(demo: true)
        store.pending["main"] = [msg("local-1", "hello", role: .user)]
        var fired = false
        withObservationTracking { _ = store.pending } onChange: { fired = true }
        store.merge([msg("w1", "streaming…")], into: "worker")
        XCTAssertFalse(fired, "an unrelated pane's message re-evaluated every chat reading `pending`")
    }

    func testAnEchoedMessageStillClearsItsPendingOne() {
        let store = AppStore(demo: true)
        store.pending["main"] = [msg("local-1", "hello", role: .user)]
        store.merge([msg("u1", "hello", role: .user)], into: "main")
        XCTAssertEqual(store.pending["main"]?.count, 0)
    }
}
