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

    // MARK: Another session, and a dropped stream

    func testWhichSessionIsAnother() {
        XCTAssertTrue(AppStore.isOtherSession("new", than: "old"))
        XCTAssertFalse(AppStore.isOtherSession("old", than: "old"))
        XCTAssertFalse(AppStore.isOtherSession("new", than: nil), "not loaded yet")
        XCTAssertFalse(AppStore.isOtherSession("new", than: ""), "a Workspace agent before its first session")
    }

    /// After /clear the new session's messages were appended to the old conversation while the chat was open.
    func testANewSessionsMessagesAreNotAddedToTheOldConversation() {
        for coalescing in [false, true] {
            let store = AppStore(demo: true)
            store.applyNewestPage(msgs(1...5), sessionId: "old", page: TranscriptPage(cursor: "m1", hasMore: false), into: "p")
            let event = try! JSONSerialization.data(withJSONObject: ["type": "messages", "paneIds": ["p"], "sessionId": "new",
                "messages": [["id": "n1", "role": "assistant", "text": "fresh", "ts": 99]]] as [String: Any])
            store.receive(event, coalescing: coalescing)
            XCTAssertEqual(store.transcripts["p"]?.map(\.id), ["m1", "m2", "m3", "m4", "m5"])
        }
    }

    /// Half a reply whose finished copy came (under another id) while the stream was down.
    func testADraftTheServerNoLongerHasIsDroppedOnceTheAgentStopped() {
        let store = AppStore(demo: true)
        let pane = AppStore.agentPane("w1")
        let draft = ChatMessage(id: "draft", role: .assistant, text: "Half a rep", ts: 5, streaming: true)
        func read(_ status: WorkspaceAgentStatus) {
            var state = WorkspaceAgentState.off("w1")
            state.status = status
            store.workspaceAgents["w1"] = state
            store.applyNewestPage(msgs(1...6), sessionId: "s", page: TranscriptPage(cursor: "m1", hasMore: false), into: pane)
        }
        read(.working)
        store.merge([draft], into: pane)
        read(.working)
        XCTAssertTrue(store.transcripts[pane]!.contains { $0.id == "draft" }, "still being written")
        read(.idle)
        XCTAssertFalse(store.transcripts[pane]!.contains { $0.id == "draft" })
        XCTAssertEqual(store.transcripts[pane]?.count, 6)
    }
}
