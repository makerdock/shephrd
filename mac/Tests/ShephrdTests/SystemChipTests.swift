import XCTest
@testable import Shephrd

/// Shephrd's own turns as chat chips (SystemChips.swift): reports, reminders and the compaction summary never show as
/// your bubble, consecutive reports collapse into one chip, and a quick reply is "↩︎ <choice>".
final class SystemChipTests: XCTestCase {
    private func user(_ id: String, _ text: String, notice: ChatNotice? = nil) -> ChatMessage {
        ChatMessage(id: id, role: .user, text: text, ts: Double(id.hashValue & 0xffff), notice: notice)
    }

    private func agent(_ id: String, _ text: String) -> ChatMessage {
        ChatMessage(id: id, role: .assistant, text: text, ts: 0)
    }

    func testConsecutiveReportsCollapseAndRepliesStayMessages() {
        let entries = ChatEntry.build([
            user("r1", "[report] \"Docs\" (w1:t2) reports [done]: merged."),
            user("r2", "[report] \"API\" (w1:t3) reports [blocked]: waiting."),
            user("r3", "[report] 2 updates:\n- a\n- b"),
            agent("a1", "Docs merged; API is waiting on you."),
            user("r4", "[report] \"Docs\" closed."),
            user("m1", "ship it"),
        ])
        XCTAssertEqual(entries.count, 4)
        guard case .chip(let first) = entries[0] else { return XCTFail("expected a chip") }
        XCTAssertEqual(first.kind, .updates)
        XCTAssertEqual(first.label, "📥 3 updates read")
        XCTAssertEqual(first.id, "r1")
        guard case .message(let reply) = entries[1] else { return XCTFail("expected the agent's reply") }
        XCTAssertEqual(reply.id, "a1")
        guard case .chip(let single) = entries[2] else { return XCTFail("expected a chip") }
        XCTAssertEqual(single.label, "📥 1 update read")
        guard case .message(let mine) = entries[3] else { return XCTFail("expected your message") }
        XCTAssertEqual(mine.text, "ship it")
    }

    func testAReminderAndACompactionAreTheirOwnChips() {
        let reminder = ChatNotice(kind: .reminder, summary: "3 changes", body: "Session health check: 3 changes", title: "Session health check")
        let compaction = ChatNotice(kind: .compaction, summary: "Context compacted", body: "Earlier we built the chip.")
        let entries = ChatEntry.build([
            user("c1", "Earlier we built the chip.", notice: compaction),
            user("rem", "[reminder] Session health check: 3 changes", notice: reminder),
            user("rep", "[report] x"),
        ])
        XCTAssertEqual(entries.count, 3)
        guard case .chip(let c) = entries[0], case .chip(let r) = entries[1] else { return XCTFail("expected chips") }
        XCTAssertEqual(c.label, "Context compacted")
        XCTAssertEqual(c.body, "Earlier we built the chip.")
        XCTAssertEqual(r.label, "⏰ Reminder: Session health check")
    }

    func testTheCompactionSummaryIsKnownWithoutTheServersNotice() {
        // History from an older server: no notice on the wire, only the summary's opening words.
        let text = "This session is being continued from a previous conversation that ran out of context.\n\nSummary: …"
        let chip = SystemChip(user("c", text))
        XCTAssertEqual(chip?.kind, .compaction)
        XCTAssertEqual(chip?.body, text)
        XCTAssertEqual(SystemChip(user("s", "[shephrd] Scheduled run “QA”:\nRun it."))?.label, "Scheduled run “QA”")
        XCTAssertEqual(SystemChip(user("h", "[reminder] Session health check: 2 changes"))?.label, "⏰ Reminder: Session health check")
        XCTAssertNil(SystemChip(user("u", "please continue")))
        XCTAssertNil(SystemChip(agent("a", "[report] quoted by the agent")))
    }

    func testANoticeKindThisBuildDoesNotKnowIsStillAChip() throws {
        let json = #"{"id":"x","role":"user","text":"[audit] something","ts":1,"notice":{"kind":"audit","summary":"something","body":"something","title":"Audit"}}"#
        let m = try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
        XCTAssertEqual(m.notice?.kind, .unknown)
        XCTAssertEqual(SystemChip(m)?.label, "Audit")
    }

    func testAQuickReplyIsCompactAndATypedReplyKeepsItsQuote() {
        let pick = ReplyRef(id: "ask:req_1", quote: "Merge #29?")
        XCTAssertEqual(pick.pickLabel("Merge #29"), "↩︎ Merge #29")
        XCTAssertNil(pick.pickLabel("Not yet.\nWait for the iOS build first."))
        XCTAssertNil(ReplyRef(id: "msg_7f3a", quote: "Should I merge?").pickLabel("yes"))
    }

    /// A quick reply says what it answers: the card's question over the pill. A reference with no words says nothing.
    func testAQuickReplyCarriesWhatItAnswers() {
        let pick = ReplyRef(id: "ask:req_1", quote: "  Merge #481 (eve badge → Vercel triangle)?\n")
        XCTAssertEqual(pick.contextLine, "Merge #481 (eve badge → Vercel triangle)?")
        XCTAssertEqual(pick.pickLabel("Merge"), "↩︎ Merge")
        XCTAssertNil(ReplyRef(id: "ask:req_2", quote: "  ").contextLine, "no words: the plain pill, as before")
    }
}
