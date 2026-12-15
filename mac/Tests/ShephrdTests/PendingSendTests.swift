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

    /// The server's transcript reader rewrites what was typed (`cleanUserText`): the echo still resolves it.
    func testAnEchoTheServerRewroteStillResolvesIt() {
        for (typed, shown) in [("look at [Image #1] please", "look at 🖼 please"),
                               ("<pasted_content id=\"1\">line one</pasted_content> fix it", "line one fix it"),
                               ("!git  status", "! git status"), ("two\n\n\nlines ", "two\nlines")] {
            let p = PendingSend(text: typed, existing: [], id: "c", sentAt: 1_000_000)
            XCTAssertEqual(PendingSend.echoes(of: [p], in: [user("u1", shown, ts: 1_000_010)]), ["u1": "c"], typed)
        }
    }

    // MARK: The Mac's `AppStore.pending`

    /// "ok" twice: the server sends the first one again when its ack changes, and that dropped the second one's bubble.
    @MainActor func testAnOldMessageSentAgainByTheServerDoesNotDropANewOneWithItsWords() throws {
        let store = AppStore(demo: true)
        let now = Date().timeIntervalSince1970 * 1000
        store.merge([user("u1", "ok", ts: now - 5_000)], into: "p")
        store.send("ok", to: "p", showIn: "p")
        let sent = try XCTUnwrap(store.pending["p"]?.first?.id)
        store.merge([user("u1", "ok", ts: now - 5_000)], into: "p")
        XCTAssertEqual(store.pending["p"]?.map(\.id), [sent], "still waiting for its own echo")
        store.merge([user("u2", "ok", ts: now + 50)], into: "p")
        XCTAssertEqual(store.pending["p"]?.count, 0)
        XCTAssertEqual(store.echoes, ["u2"], "its bubble is already on screen, so the echo does not fade in again")
        XCTAssertNil(store.pendingSends[sent])
    }

    @MainActor func testOneEchoLeavesTheOtherOfTwoEqualMessages() {
        let store = AppStore(demo: true)
        store.send("again", to: "p", showIn: "p")
        store.send("again", to: "p", showIn: "p")
        store.merge([user("u1", "again", ts: Date().timeIntervalSince1970 * 1000)], into: "p")
        XCTAssertEqual(store.pending["p"]?.count, 1)
    }
}
