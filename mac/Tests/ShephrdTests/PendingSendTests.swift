import Foundation
import XCTest
@testable import Shephrd

/// `PendingSend`: a sent message leaves the pending list when its echo comes back, from any read of the chat.
final class PendingSendTests: XCTestCase {
    private func user(_ id: String, _ text: String, ts: Double) -> ChatMessage {
        ChatMessage(id: id, role: .user, text: text, ts: ts)
    }

    func testAnEchoFromAPageReadResolvesIt() {
        // The stream missed the echo; the chat read on reconnect (or at the timeout) has it among newer replies.
        let p = PendingSend(text: "Settings page on the iPhone", existing: [], id: "c1", sentAt: 1_000_000)
        let page = [
            user("u1", "Settings page on the iPhone", ts: 1_000_200),
            ChatMessage(id: "stream:msg_1:0", role: .assistant, text: "Started a Session.", ts: 1_002_000),
        ]
        XCTAssertEqual(PendingSend.unechoed([p], by: page), [])
    }

    func testAMessageTheChatAlreadyHadIsNotItsEcho() {
        // "ok" sent twice: the first one's echo must not resolve the second.
        let before = [user("u1", "ok", ts: 900_000)]
        let p = PendingSend(text: "ok", existing: before, id: "c2", sentAt: 1_000_000)
        XCTAssertEqual(PendingSend.unechoed([p], by: before), [p])
        XCTAssertEqual(PendingSend.unechoed([p], by: before + [user("u2", "ok", ts: 1_000_100)]), [])
    }

    func testOneEchoResolvesOnePendingMessage() {
        let a = PendingSend(text: "again", existing: [], id: "a", sentAt: 1_000_000)
        let b = PendingSend(text: "again", existing: [], id: "b", sentAt: 1_000_001)
        XCTAssertEqual(PendingSend.unechoed([a, b], by: [user("u1", "again", ts: 1_000_050)]).map(\.id), ["b"])
    }

    func testAReplyWaitsForItsWordsAndAttachmentsShowAfterThem() {
        let p = PendingSend(text: "look", attachments: ["/u/a.png"], existing: [], id: "c3", sentAt: 1_000_000)
        XCTAssertEqual(p.shown, "look\n\n/u/a.png")
        XCTAssertEqual(PendingSend.unechoed([p], by: [user("u1", "look\n\n/u/a.png", ts: 1_000_010)]), [])
    }
}
