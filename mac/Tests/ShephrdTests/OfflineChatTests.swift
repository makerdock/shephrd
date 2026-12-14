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

    func testOfflineContentDecodes() throws {
        let json = #"{"mode":"terminal","text":"","offline":true}"#.data(using: .utf8)!
        XCTAssertEqual(try JSONDecoder().decode(ChannelContent.self, from: json), .offline)
        let plain = #"{"mode":"terminal","text":"x"}"#.data(using: .utf8)!
        XCTAssertEqual(try JSONDecoder().decode(ChannelContent.self, from: plain), .terminal(text: "x"))
    }
}
