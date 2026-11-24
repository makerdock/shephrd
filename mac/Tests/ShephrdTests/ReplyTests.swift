import XCTest
@testable import Shephrd

/// Replies (docs/API.md "Replies"): the header the apps send and the parse that mirrors the server's `parseReply`.
final class ReplyTests: XCTestCase {
    func testAReplyToAMessageRoundTrips() {
        let m = ChatMessage(id: "msg_7f3a", role: .assistant, text: "PR #41 is green. **Should I merge it now?**", ts: 0)
        let draft = ReplyDraft(message: m, author: "Workspace agent")
        XCTAssertEqual(draft.ref.quote, "PR #41 is green. Should I merge it now?")
        let wire = draft.wireText("Wait for the iOS build.")
        XCTAssertEqual(wire, "[reply to msg_7f3a] \"PR #41 is green. Should I merge it now?\"\nWait for the iOS build.")
        let parsed = ReplyRef.parse(wire)
        XCTAssertEqual(parsed?.ref, draft.ref)
        XCTAssertEqual(parsed?.text, "Wait for the iOS build.")
    }

    func testACardQuickReplyParsesToItsWords() {
        // A decision card's button sends this; the pending bubble must match the echo, which is just "Merge".
        let parsed = ReplyRef.parse("Re: Merge the auth PR? (approval ask:req_abc-1) — Merge")
        XCTAssertEqual(parsed?.ref, ReplyRef(id: "ask:req_abc-1", quote: "Merge the auth PR?"))
        XCTAssertEqual(parsed?.text, "Merge")
    }

    func testPlainTextIsNotAReply() {
        XCTAssertNil(ReplyRef.parse("hello"))
        XCTAssertNil(ReplyRef.parse("Re: lunch?"))
    }

    func testAnImagesOnlyReplyHasNoWords() {
        // The phone sends the header alone with images; the server appends their paths after it.
        let parsed = ReplyRef.parse("[reply to m1] \"q\"\n")
        XCTAssertEqual(parsed?.ref, ReplyRef(id: "m1", quote: "q"))
        XCTAssertEqual(parsed?.text, "")
    }

    func testQuotesAreOneShortLineOfWords() {
        let long = ReplyRef(id: "m", quote: String(repeating: "word ", count: 60))
        XCTAssertEqual(long.quote.count, ReplyRef.quoteMax)
        XCTAssertTrue(long.quote.hasSuffix("…"))
        XCTAssertEqual(ReplyDraft.plain("## Plan\n- [the PR](https://x) is `green`\n```ui\n{\"a\":1}\n```\ndone"), "Plan\nthe PR is green\n … \ndone")
    }
}
