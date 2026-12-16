import XCTest
@testable import Shephrd

/// Messages one agent sends another (`ChatMessage.relay`, Models/Relay.swift): the wire decodes with and without the
/// field, a relay is its own chat item (never your bubble, never a chip), the Workspace agent's `send_to_session` shows
/// the message it sent, and a long body folds to a preview that still renders.
final class RelayTests: XCTestCase {
    private func decode(_ json: String) throws -> ChatMessage {
        try JSONDecoder().decode(ChatMessage.self, from: Data(json.utf8))
    }

    // MARK: Wire

    func testDecodesTheServersRelay() throws {
        let m = try decode(#"{"id":"r","role":"user","text":"[from the Workspace agent] Rebase on main.","ts":1,"relay":{"from":"workspace-agent","body":"Rebase on main."}}"#)
        XCTAssertEqual(m.relay, ChatRelay(from: .workspaceAgent, body: "Rebase on main."))
        XCTAssertEqual(m.relayed?.body, "Rebase on main.")
        XCTAssertNil(m.folded)
    }

    func testAnOlderServerStillGetsARelayFromTheTag() throws {
        let m = try decode(#"{"id":"r","role":"user","text":"[from the Workspace agent]   Also delete the tmp dir.\n\nThen rerun.","ts":1}"#)
        XCTAssertNil(m.relay)
        XCTAssertEqual(m.relayed, ChatRelay(from: .workspaceAgent, body: "Also delete the tmp dir.\n\nThen rerun."))
        XCTAssertNil(m.folded, "a relay is not folded into a chip")
    }

    func testAProjectAgentsMessageIsARelayNotAShephrdChip() throws {
        let m = try decode(#"{"id":"w","role":"user","text":"[shephrd] Message from your Project agent: rebase on main","ts":1}"#)
        XCTAssertEqual(m.relayed, ChatRelay(from: .projectAgent, body: "rebase on main"))
        XCTAssertNil(m.folded)
        // Any other [shephrd] prompt is still a chip.
        let run = try decode(#"{"id":"s","role":"user","text":"[shephrd] Scheduled run “QA”: go","ts":1}"#)
        XCTAssertNil(run.relayed)
        XCTAssertEqual(run.folded?.kind, .shephrd)
    }

    func testAnUnknownSenderOrABadRelayNeverCostsTheMessage() throws {
        let unknown = try decode(#"{"id":"u","role":"user","text":"hi","ts":1,"relay":{"from":"supervisor","body":"hi"}}"#)
        XCTAssertEqual(unknown.relay?.from, .unknown)
        let bad = try decode(#"{"id":"b","role":"user","text":"ship it","ts":1,"relay":{"from":3}}"#)
        XCTAssertNil(bad.relay)
        XCTAssertEqual(bad.text, "ship it")
        XCTAssertNil(bad.relayed)
    }

    func testOnlyAUserTurnThatStartsWithTheTagIsARelay() {
        XCTAssertNil(ChatMessage(id: "a", role: .assistant, text: "[from the Workspace agent] x", ts: 1).relayed)
        XCTAssertNil(ChatMessage(id: "u", role: .user, text: "it said [from the Workspace agent] x", ts: 1).relayed)
    }

    // MARK: Chat items

    func testARelayIsItsOwnItemBetweenWorkBlocks() {
        let items = ChatItem.build([
            ChatMessage(id: "t", role: .tool, text: "", ts: 1, tools: [ToolCall(name: "Bash", hint: "ls")]),
            ChatMessage(id: "r", role: .user, text: "[from the Workspace agent] Also rerun the tests.", ts: 2),
            ChatMessage(id: "a", role: .assistant, text: "On it.", ts: 3),
        ])
        XCTAssertEqual(items.map(\.id), ["work-t-0", "r", "a"])
        guard case .relay(let m) = items[1] else { return XCTFail("expected a relay, got \(items[1])") }
        XCTAssertEqual(m.relayed?.body, "Also rerun the tests.")
        // It starts a turn, as yours does: the block before it is not the live one.
        XCTAssertNil(ChatItem.openWork(Array(items.prefix(2)), working: true))
    }

    func testSendToSessionIsASentRelayWithItsMessage() {
        let input = #"{"session":"w1:t65","prompt":"The user added: show the error under the row.","requestId":"req_5d02"}"#
        let send = ToolCall(name: "mcp__shephrd__send_to_session", hint: nil, state: .ok,
                            detail: .mcp(server: "shephrd", tool: "send_to_session", input: input), result: #"{"sent":"w1:t65"}"#)
        let spawn = ToolCall(name: "mcp__shephrd__spawn_session", hint: nil, state: .ok,
                             detail: .mcp(server: "shephrd", tool: "spawn_session", input: #"{"title":"X","prompt":"go"}"#))
        let items = ChatItem.build([ChatMessage(id: "a", role: .assistant, text: "", ts: 5, tools: [send, spawn])])
        XCTAssertEqual(items.map(\.id), ["relay-a-0", "session-a-1"])
        guard case .sentRelay(_, _, let sent, let ts) = items[0] else { return XCTFail("expected a sent relay") }
        XCTAssertEqual(sent, SentRelay(tool: "send_to_session", to: "w1:t65", body: "The user added: show the error under the row."))
        XCTAssertEqual(ts, 5)
    }

    func testMessageProjectIsASentRelayAndAnEmptyMessageIsNot() {
        let call = ToolCall(name: "mcp__plugin_shephrd_shephrd__message_project", hint: nil,
                            detail: .mcp(server: "plugin_shephrd_shephrd", tool: "message_project", input: #"{"orchestrator":"Mirror reattach","text":"Rebase."}"#))
        XCTAssertEqual(SentRelay.of(call), SentRelay(tool: "message_project", to: "Mirror reattach", body: "Rebase."))
        // Still streaming in: no message yet, so it stays a Session row until it has one.
        let early = ToolCall(name: "mcp__shephrd__send_to_session", hint: nil, state: .pending,
                             detail: .mcp(server: "shephrd", tool: "send_to_session", input: #"{"session":"w1:t65"}"#))
        XCTAssertNil(SentRelay.of(early))
        XCTAssertNil(SentRelay.of(ToolCall(name: "mcp__other__send_to_session", hint: nil)))
    }

    // MARK: The fold

    func testAShortBodyIsNotFolded() {
        XCTAssertNil(RelayClamp.preview("Rebase on main, then rerun the tests."))
        XCTAssertNil(RelayClamp.preview("one\ntwo\nthree\nfour"))
    }

    func testALongBodyFoldsToFourLines() {
        let p = RelayClamp.preview("one\ntwo\nthree\nfour\nfive")
        XCTAssertEqual(p, "one\ntwo\nthree\nfour…")
    }

    func testALongParagraphIsCutAtAWord() throws {
        let body = String(repeating: "word ", count: 120)
        let p = try XCTUnwrap(RelayClamp.preview(body))
        XCTAssertLessThanOrEqual(p.count, RelayClamp.characters + 1)
        XCTAssertTrue(p.hasSuffix("word…"), p)
    }

    func testAnUnbrokenStringIsCutWhereItIs() throws {
        let url = "https://example.com/" + String(repeating: "a", count: 600)
        let p = try XCTUnwrap(RelayClamp.preview(url))
        XCTAssertEqual(p.count, RelayClamp.characters + 1)
    }

    func testACodeFenceTheCutOpensIsClosed() throws {
        let body = "Run this:\n```sh\nnpm ci\nnpm test\nnpm run lint\n```"
        let p = try XCTUnwrap(RelayClamp.preview(body))
        XCTAssertEqual(p, "Run this:\n```sh\nnpm ci\nnpm test\n…\n```")
    }

    func testTrailingBlankLinesAreDropped() {
        XCTAssertEqual(RelayClamp.preview("one\n\n\n\nfive"), "one…")
    }
}
