import XCTest
@testable import Shephrd

/// Chat cards on the wire (`ChatCard`, `AttentionGroupEntry` in packages/shared; `ChatQuestion` here): a folded answer
/// card decodes with its group, and a decision card's quick reply is the Reply format the server matches
/// (chat-cards.ts `matchReply`). `Wire.swift` is shared with the iPhone app, so this covers both.
final class ChatCardDecodingTests: XCTestCase {
    func testGroupedAnswerCardDecodes() throws {
        let json = """
        {"id": "answers:req_a", "workspaceId": "w1", "kind": "answer", "title": "2 answers", "summary": "s", "at": 2,
         "orchestratorId": null, "paneId": null, "requestId": "req_b", "pr": null, "options": [], "actions": ["acknowledge", "dismiss"],
         "delivery": {"outcome": "answer", "summary": "B.", "orchestratorId": null, "deliveredAt": 2},
         "chat": {"kind": "answer", "question": "Q b?", "refs": [{"kind": "pr", "label": "#18", "url": "https://github.com/a/b/pull/18"}],
                  "anchor": {"paneId": "agent:w1", "at": 2, "messageId": "m2"}},
         "group": [
           {"id": "outcome:req_b", "requestId": "req_b", "title": "Q b?", "summary": "B.", "at": 2,
            "chat": {"kind": "answer", "question": "Q b?", "refs": [], "anchor": {"paneId": "agent:w1", "at": 2}}},
           {"id": "outcome:req_a", "requestId": "req_a", "title": "Q a?", "summary": "A.", "at": 1,
            "chat": {"kind": "answer", "question": "Q a?", "anchor": {"paneId": "agent:w1", "at": 1, "messageId": null}}}]}
        """
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(json.utf8))
        XCTAssertEqual(item.group?.map(\.requestId), ["req_b", "req_a"])
        XCTAssertEqual(item.chat?.refs.first?.label, "#18")
        XCTAssertEqual(item.chat?.anchor.messageId, "m2")
        XCTAssertEqual(item.decisions, [.acknowledge])
        XCTAssertFalse(item.isChatDecision)
    }

    func testDecisionQuickReplyUsesTheReplyFormat() throws {
        let json = """
        {"id": "ask:req_d", "workspaceId": "w1", "kind": "approval", "title": "Merge #24?", "summary": "Checks pass.", "at": 1,
         "options": [{"key": "c1", "label": "Merge", "description": null}, {"key": "c2", "label": "Not now", "description": null}],
         "actions": ["answer", "dismiss"],
         "chat": {"kind": "decision", "question": "Merge #24?", "refs": [], "anchor": {"paneId": "agent:w1", "at": 1},
                  "choices": [{"key": "c1", "label": "Merge", "reply": "Merge #24"}, {"key": "c2", "label": "Not now"}], "chosen": null}}
        """
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(json.utf8))
        XCTAssertTrue(item.isChatDecision)
        XCTAssertEqual(item.chatReply(optionIndex: 0), "Re: Merge #24? (approval ask:req_d) — Merge #24")
        XCTAssertEqual(item.chatReply(optionIndex: 1), "Re: Merge #24? (approval ask:req_d) — Not now")
        XCTAssertNil(item.chatReply(optionIndex: 2))
    }

    func testRequestWithChatDecodes() throws {
        let json = #"{"id": "req_d", "workspaceId": "w1", "text": "Merge #24?", "status": "review", "chat": {"kind": "decision", "question": "Merge #24?", "anchor": {"paneId": "agent:w1", "at": 1}}}"#
        let r = try JSONDecoder().decode(RequestRecord.self, from: Data(json.utf8))
        XCTAssertEqual(r.chat?.isDecision, true)
        XCTAssertEqual(r.chat?.choices, [])
    }
}

/// QA media on the wire (`AttentionMedia`): a card's media decodes, same-origin URLs resolve against the server, and
/// only `https` remote URLs are fetched.
final class MediaDecodingTests: XCTestCase {
    func testCardMediaDecodesAndResolves() throws {
        let json = """
        {"id": "outcome:req_m", "workspaceId": "w1", "kind": "ops", "title": "Done: x", "summary": "s", "at": 1, "actions": ["done"],
         "media": [{"kind": "image", "url": "/api/media?path=%2Fx%2Fa.png", "caption": "Before", "source": "report"},
                   {"kind": "video", "url": "https://github.com/user-attachments/assets/abc", "width": 1280, "height": 720}]}
        """
        let item = try JSONDecoder().decode(AttentionItem.self, from: Data(json.utf8))
        XCTAssertEqual(item.media?.count, 2)
        XCTAssertTrue(item.media![0].isLocal)
        XCTAssertTrue(item.media![1].isVideo)
        let base = URL(string: "http://127.0.0.1:4848/api")!
        XCTAssertEqual(MediaDecode.resolve(item.media![0].url, base: base)?.absoluteString, "http://127.0.0.1:4848/api/media?path=%2Fx%2Fa.png")
        XCTAssertEqual(MediaDecode.resolve(item.media![1].url, base: base)?.host, "github.com")
        XCTAssertNil(MediaDecode.resolve("http://tracker.example/p.png", base: base))
    }
}
