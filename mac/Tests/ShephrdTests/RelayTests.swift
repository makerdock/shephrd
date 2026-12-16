import XCTest
@testable import Shephrd

/// Messages one agent sends another (`ChatMessage.relay`, Models/Relay.swift): the wire decodes with and without the
/// field, a relay is its own chat item (never your bubble, never a chip) and relays in a row share one, the Workspace
/// agent's `send_to_session` carries the message it sent, and the notice line says who and which way.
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
        guard case .relays(_, let entries) = items[1], case .received(_, let relay)? = entries.first else { return XCTFail("expected a relay, got \(items[1])") }
        XCTAssertEqual(relay.body, "Also rerun the tests.")
        // It starts a turn, as yours does: the block before it is not the live one.
        XCTAssertNil(ChatItem.openWork(Array(items.prefix(2)), working: true))
    }

    func testRelaysInARowAreOneGroup() {
        let items = ChatItem.build([
            ChatMessage(id: "r1", role: .user, text: "[from the Workspace agent] one", ts: 1),
            ChatMessage(id: "r2", role: .user, text: "[from the Workspace agent] two", ts: 2),
            ChatMessage(id: "r3", role: .user, text: "[from the Workspace agent] three", ts: 3),
            ChatMessage(id: "u", role: .user, text: "ship it", ts: 4),
            ChatMessage(id: "r4", role: .user, text: "[from the Workspace agent] four", ts: 5),
        ])
        XCTAssertEqual(items.map(\.id), ["r1", "u", "r4"])
        guard case .relays(_, let entries) = items[0] else { return XCTFail("expected a group") }
        XCTAssertEqual(entries.map(\.id), ["r1", "r2", "r3"])
        XCTAssertEqual(entries.map(\.body), ["one", "two", "three"])
    }

    func testSendToSessionIsASentRelayWithItsMessage() {
        let input = #"{"session":"w1:t65","prompt":"The user added: show the error under the row.","requestId":"req_5d02"}"#
        let send = ToolCall(name: "mcp__shephrd__send_to_session", hint: nil, state: .ok,
                            detail: .mcp(server: "shephrd", tool: "send_to_session", input: input), result: #"{"sent":"w1:t65"}"#)
        let spawn = ToolCall(name: "mcp__shephrd__spawn_session", hint: nil, state: .ok,
                             detail: .mcp(server: "shephrd", tool: "spawn_session", input: #"{"title":"X","prompt":"go"}"#))
        let items = ChatItem.build([ChatMessage(id: "a", role: .assistant, text: "", ts: 5, tools: [send, send, spawn])])
        XCTAssertEqual(items.map(\.id), ["relay-a-0", "session-a-2"])
        guard case .relays(_, let entries) = items[0], case .sent(_, _, let sent, let ts)? = entries.first else { return XCTFail("expected a sent relay") }
        XCTAssertEqual(entries.count, 2, "two sends in a row share the group")
        XCTAssertEqual(sent, SentRelay(tool: "send_to_session", to: "w1:t65", body: "The user added: show the error under the row."))
        XCTAssertEqual(ts, 5)
        // A send is part of the agent's own turn: it doesn't end the live work block.
        XCTAssertEqual(ChatItem.openWork([.work(WorkBlock(id: "w", steps: [], start: 0, end: 0)), items[0]], working: true), "w")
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

    // MARK: The line

    func testTheLineSaysWhoAndWhichWay() {
        XCTAssertEqual(RelayLine.received(from: .workspaceAgent).text, "Received a message from Workspace agent")
        XCTAssertEqual(RelayLine.received(from: .projectAgent).text, "Received a message from Project agent")
        XCTAssertEqual(RelayLine.sent(to: "Mirror reattach", pending: false, failed: false).text, "Sent a message to Mirror reattach")
        XCTAssertEqual(RelayLine.sent(to: "Mirror", pending: true, failed: false).text, "Sending a message to Mirror")
        XCTAssertEqual(RelayLine.sent(to: "Mirror", pending: false, failed: true).text, "Couldn't send a message to Mirror")
    }

    func testASendsFailureIsReadFromItsResult() {
        func call(_ state: ToolState, _ result: String?) -> ToolCall {
            ToolCall(name: "mcp__shephrd__send_to_session", hint: nil, state: state, result: result)
        }
        XCTAssertNil(SentRelay.failure(call(.ok, #"{"sent":"w1:t65"}"#)))
        XCTAssertNil(SentRelay.failure(call(.pending, nil)))
        XCTAssertEqual(SentRelay.failure(call(.ok, "No Session \"mirror\". Call list_sessions.")), "No Session \"mirror\". Call list_sessions.")
        XCTAssertEqual(SentRelay.failure(call(.ok, #"{"error":"closed"}"#)), "closed")
        XCTAssertEqual(SentRelay.failure(call(.error, nil)), "The message was not sent.")
    }

    // MARK: The opened body

    func testALogFenceKeepsItsLinesAndAShellFenceStaysProse() {
        let text = "Output:\n```\n[01] ok\n[02] FAILED\n```\nRun:\n```sh\nnpm run lint\n```\nThanks."
        let parts = RelayPart.split(text)
        XCTAssertEqual(parts.first, .prose("Output:"))
        XCTAssertEqual(parts[1], .code("[01] ok\n[02] FAILED"))
        guard case .prose(let rest) = parts[2] else { return XCTFail("expected prose, got \(parts[2])") }
        XCTAssertTrue(rest.contains("```sh\nnpm run lint\n```"), "a shell fence is left for the command block")
        XCTAssertTrue(rest.hasSuffix("Thanks."))
        XCTAssertEqual(parts.count, 3)
    }

    func testPlainTextAndAnUnclosedFence() {
        XCTAssertEqual(RelayPart.split("No code here."), [.prose("No code here.")])
        XCTAssertEqual(RelayPart.split("Tail:\n```\nline 1\nline 2"), [.prose("Tail:"), .code("line 1\nline 2")])
    }
}
