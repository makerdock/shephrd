import XCTest
@testable import Shephrd

/// Chats open at their newest page and keep what was loaded across tab switches (`ChatPaging.swift`).
@MainActor
final class ChatPagingTests: XCTestCase {
    private func msgs(_ range: ClosedRange<Int>) -> [ChatMessage] {
        range.map { ChatMessage(id: "m\($0)", role: .assistant, text: "\($0)", ts: Double($0), tools: nil, prUrl: nil) }
    }

    func testReopeningKeepsOlderPagesAlreadyLoaded() {
        let store = AppStore(demo: true)
        store.applyNewestPage(msgs(41...60), sessionId: "s", page: TranscriptPage(cursor: "m41", hasMore: true), into: "p")
        // Scrolled up: an older page arrived and moved the cursor.
        store.merge(msgs(21...40), into: "p")
        store.transcriptPages["p"] = TranscriptPage(cursor: "m21", hasMore: true)
        // Reopened: the newest page (two new messages) meets the cached thread.
        store.applyNewestPage(msgs(43...62), sessionId: "s", page: TranscriptPage(cursor: "m43", hasMore: true), into: "p")
        XCTAssertEqual(store.transcripts["p"]?.count, 42)
        XCTAssertEqual(store.transcriptPages["p"]?.cursor, "m21", "the older pages already loaded stay")
    }

    func testAGapOrANewSessionReplacesTheThread() {
        let store = AppStore(demo: true)
        store.applyNewestPage(msgs(1...20), sessionId: "s", page: TranscriptPage(cursor: "m1", hasMore: false), into: "p")
        // More new messages than a page while the chat was closed: the page doesn't meet the thread.
        store.applyNewestPage(msgs(101...120), sessionId: "s", page: TranscriptPage(cursor: "m101", hasMore: true), into: "p")
        XCTAssertEqual(store.transcripts["p"]?.first?.id, "m101")
        XCTAssertEqual(store.transcriptPages["p"]?.cursor, "m101")
        store.applyNewestPage(msgs(1...3), sessionId: "other", page: TranscriptPage(cursor: "m1", hasMore: false), into: "p")
        XCTAssertEqual(store.transcripts["p"]?.map(\.id), ["m1", "m2", "m3"])
    }
}
