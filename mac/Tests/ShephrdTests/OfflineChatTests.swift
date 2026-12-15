import XCTest
@testable import Shephrd

/// A finished Session whose pane left the fleet says it is offline, not that it is waiting for a first message.
final class OfflineChatTests: XCTestCase {
    func testOfflineEmptyStateIsHonest() {
        let c = NoTranscriptView.emptyCopy(status: .idle, pending: false, offline: true)
        XCTAssertEqual(c.title, "This Session is offline")
        XCTAssertTrue(c.subtitle.contains("transcript is unavailable"))
    }

    func testNewSessionStillWaits() {
        XCTAssertEqual(NoTranscriptView.emptyCopy(status: .idle, pending: true, offline: false).title, "Waiting for its first message")
        XCTAssertEqual(NoTranscriptView.emptyCopy(status: .working, pending: false, offline: false).title, "Starting…")
        XCTAssertEqual(NoTranscriptView.emptyCopy(status: .blocked, pending: false, offline: false).title, "It needs an answer before it can start")
    }

    @MainActor
    func testALiveMessageEndsTheOfflineNote() {
        let store = AppStore(demo: true)
        store.offlinePanes.insert("w1:p9")
        store.receiveMessages([ChatMessage(id: "m1", role: .assistant, text: "back", ts: 1)], sessionId: "s1", into: "w1:p9")
        XCTAssertFalse(store.offlinePanes.contains("w1:p9"))
    }

    func testOfflineContentDecodes() throws {
        let json = #"{"mode":"terminal","text":"","offline":true}"#.data(using: .utf8)!
        XCTAssertEqual(try JSONDecoder().decode(ChannelContent.self, from: json), .offline)
        let plain = #"{"mode":"terminal","text":"x"}"#.data(using: .utf8)!
        XCTAssertEqual(try JSONDecoder().decode(ChannelContent.self, from: plain), .terminal(text: "x"))
    }

    func testOfflineTranscriptKeepsItsMessagesAndFlag() throws {
        let json = #"{"mode":"transcript","sessionId":"s1","offline":true,"messages":[{"id":"m1","role":"user","text":"hi","ts":1}],"page":{"cursor":null,"hasMore":false}}"#.data(using: .utf8)!
        guard case .transcript(let id, let messages) = try JSONDecoder().decode(ChannelContent.self, from: json) else { return XCTFail("not a transcript") }
        XCTAssertEqual(id, "s1")
        XCTAssertEqual(messages.map(\.text), ["hi"])
        XCTAssertEqual(try JSONDecoder().decode(PagedContent.self, from: json).offline, true)
        let live = #"{"mode":"transcript","sessionId":"s1","messages":[]}"#.data(using: .utf8)!
        XCTAssertNotEqual(try JSONDecoder().decode(PagedContent.self, from: live).offline, true)
    }
}
