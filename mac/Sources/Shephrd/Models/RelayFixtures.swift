import Foundation

/// Made-up chats for the relay block's screenshots, the worst cases included (Foundation only: the iPhone's
/// `-relayFixture` screen reads them too). The Mac renders them with `--render-relays` (RelaySnapshot.swift).
/// - `session`: a Session's chat with the Workspace agent's messages in it: a short one, a long plan addition, one with
///   a code block (the two back to back), one long unbroken log URL, a 60-line log, and its own reply around them.
/// - `worker`: a Worker's chat with its Project agent's message.
/// - `workspace`: the Workspace agent's chat with what it sent: a short message, a long one beside other tool calls, a
///   refusal and a `message_project` to a Project with a very long name in one turn, one still sending, and a burst of
///   six sends in a row.
/// The turns carry no `relay`: as history does, they are known by their tag (`ChatRelay.of`).
enum RelayFixtures {
    static let session = "Mirror reattach"
    static let longName = "Extraordinarily long Project name that never fits on one line in the header of a message block"

    static let planAddition = """
    Addition from the user for the plan: the all-PR review must also look at merge conflicts and get them resolved.

    - A PR with conflicts is **not** "ready for approval".
    - Route it like the rest: the routine detects conflicts and sends the owning Session (or a fix agent) to rebase.
    - If the resolution needs a product decision, it goes to Needs you.

    Include it in the plan's decision table and its tests, and say in the PR body which PRs it was tried on.
    """

    static let commands = """
    Run these before you push, and paste the failures if any:
    ```sh
    npm run lint
    (cd mac && swift build)
    node --test server/src/transcripts/notice.test.ts
    npm test -- --grep reattach
    ```
    """

    static let logURL = "Logs from the failing run: https://ci.example.com/runs/8812/artifacts/" + String(repeating: "f3a9c01e", count: 24) + "/stderr.txt"

    static let longLog = "Full output of the failing run:\n```\n" + (1...60).map { "[\($0 < 10 ? "0" : "")\($0)] reattach: pane w1:t65 probe \($0 % 7 == 0 ? "FAILED: socket closed by peer" : "ok") after \($0 * 13) ms" }.joined(separator: "\n") + "\n```"

    static func sessionChat(now: Double) -> [ChatMessage] {
        let min = 60_000.0
        func relay(_ id: String, _ body: String, _ ago: Double) -> ChatMessage {
            ChatMessage(id: id, role: .user, text: "[from the Workspace agent] \(body)", ts: now - ago * min)
        }
        return [
            relay("r1", "Fix the mirror reattach on wake: when the box comes back, keep the old pane id instead of making a new one.", 40),
            ChatMessage(id: "a1", role: .assistant, text: "On it. Reading the reattach path in `server/src/cloud/bridge.ts`.", ts: now - 39 * min),
            relay("r2", planAddition, 30),
            relay("r3", commands, 29),
            ChatMessage(id: "a2", role: .assistant, text: "Added both to the plan. Running the checks now.", ts: now - 28 * min),
            ChatMessage(id: "u1", role: .user, text: "Also keep the toast short.", ts: now - 20 * min),
            relay("r4", logURL, 12),
            relay("r5", longLog, 12),
            ChatMessage(id: "a3", role: .assistant, text: "The run failed on a stale lockfile; fixed and pushed.", ts: now - 11 * min),
        ]
    }

    static func workerChat(now: Double) -> [ChatMessage] {
        [
            ChatMessage(id: "w1", role: .user, text: "[shephrd] Message from your Project agent: rebase on main, then rerun the reattach test and report what failed.", ts: now - 6 * 60_000),
            ChatMessage(id: "w2", role: .assistant, text: "Rebased. The reattach test passes.", ts: now - 5 * 60_000),
        ]
    }

    static func send(_ session: String, _ prompt: String, state: ToolState = .ok, result: String?) -> ToolCall {
        let input = (try? JSONSerialization.data(withJSONObject: ["session": session, "prompt": prompt])).map { String(decoding: $0, as: UTF8.self) }
        return ToolCall(name: "mcp__shephrd__send_to_session", hint: nil, state: state,
                        detail: .mcp(server: "shephrd", tool: "send_to_session", input: input), result: result)
    }

    static func workspaceChat(now: Double, sessionId: String) -> [ChatMessage] {
        let min = 60_000.0
        let bash = ToolCall(name: "Bash", hint: "gh pr list --state open", state: .ok)
        let message = ToolCall(name: "mcp__plugin_shephrd_shephrd__message_project", hint: nil, state: .ok,
                               detail: .mcp(server: "plugin_shephrd_shephrd", tool: "message_project",
                                            input: #"{"orchestrator":"\#(longName)","text":"Hold the merge until the reattach fix lands."}"#),
                               result: #"{"ok":true}"#)
        return [
            ChatMessage(id: "u1", role: .user, text: "Tell the mirror Session to keep the old pane id, and add the merge-conflict review to the plan.", ts: now - 31 * min),
            ChatMessage(id: "a1", role: .assistant, text: "Passing both on.", ts: now - 30 * min),
            ChatMessage(id: "t1", role: .tool, text: "", ts: now - 30 * min, tools: [
                send(sessionId, "Fix the mirror reattach on wake: when the box comes back, keep the old pane id instead of making a new one.", result: #"{"sent":"\#(sessionId)"}"#),
            ]),
            ChatMessage(id: "t2", role: .tool, text: "", ts: now - 29 * min, tools: [
                bash,
                send(sessionId, planAddition, result: #"{"sent":"\#(sessionId)"}"#),
            ]),
            ChatMessage(id: "t3", role: .tool, text: "", ts: now - 2 * min, tools: [
                send("mirror", "Status?", result: "No Session \"mirror\". Call list_sessions."),
                message,
            ]),
            ChatMessage(id: "t4", role: .tool, text: "", ts: now - 1 * min, tools: [
                send(sessionId, commands, state: .pending, result: nil),
            ]),
            ChatMessage(id: "a2", role: .assistant, text: "Asking every open Session for its status.", ts: now - 0.5 * min),
            ChatMessage(id: "t5", role: .tool, text: "", ts: now - 0.4 * min, tools: (1...6).map { n in
                send(n == 3 ? longName : "Session \(n)", "Status? Reply with one line: done, blocked (on what), or working (on what).", result: #"{"sent":"w9:t9\#(n)"}"#)
            }),
        ]
    }
}
