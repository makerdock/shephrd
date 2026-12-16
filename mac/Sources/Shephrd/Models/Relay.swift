import Foundation

// A message one agent sent another, as a quiet notice line in both apps (Foundation only: the iPhone compiles this file
// too, mobile/project.yml). Two directions, one element:
// - in the receiver's chat, the turn the server marked `ChatMessage.relay`: "Received a message from Workspace agent";
// - in the sender's chat, the tool call that sent it (`send_to_session`, `message_project`): "Sent a message to Mirror".
// The line is collapsed by default; its chevron opens the whole message in place, selectable and copyable. Relays in a
// row stack as one group (`RelayEntry.group`), so ten of them read as a short list, not ten spaced-out rows.

extension ChatRelay.From {
    /// The sender's name on the line.
    var label: String {
        switch self {
        case .workspaceAgent: return "Workspace agent"
        case .projectAgent: return "Project agent"
        case .unknown: return "another agent"
        }
    }
}

/// A sent message, read from the sender's tool call: who it went to and what it said.
struct SentRelay: Hashable, Sendable {
    /// The tool, without its MCP prefix.
    var tool: String
    /// What the call names as the receiver: a tab id, a name, or nil.
    var to: String?
    var body: String

    /// The tools that send a message to another agent, by their full names: the Workspace agent's own
    /// `mcp__shephrd__send_to_session`, and the plugin's `message_project` (`/mcp/message`).
    static func tool(_ name: String) -> String? {
        if name == "mcp__shephrd__send_to_session" { return "send_to_session" }
        if name.hasPrefix("mcp__"), name.hasSuffix("shephrd__message_project") { return "message_project" }
        return nil
    }

    /// The message a call sent, from its JSON input (`{session, prompt}` / `{orchestrator, text}`). Nil for any other
    /// tool, or a call whose input has no message yet (it is still streaming in).
    static func of(name: String, input: [String: Any]) -> SentRelay? {
        guard let tool = tool(name) else { return nil }
        let keys = tool == "send_to_session" ? ("session", "prompt") : ("orchestrator", "text")
        guard let body = (input[keys.1] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines), !body.isEmpty else { return nil }
        return SentRelay(tool: tool, to: input[keys.0] as? String, body: body)
    }

    /// The message a tool call sent, nil for any other call.
    static func of(_ call: ToolCall) -> SentRelay? {
        guard tool(call.name) != nil else { return nil }
        return of(name: call.name, input: input(call))
    }

    /// An MCP call's JSON input (`ToolDetail.mcp`), empty when it has none or it isn't JSON.
    static func input(_ call: ToolCall) -> [String: Any] {
        guard case .mcp(_, _, let raw)? = call.detail, let raw, let data = raw.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return [:] }
        return obj
    }

    /// Why the send failed: the tool's error, a refusal it answered in plain text ("No Session …"), or a JSON `error`.
    /// Nil while it runs and when it went through.
    static func failure(_ call: ToolCall) -> String? {
        let text = call.result?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if call.state == .error { return text.isEmpty ? "The message was not sent." : text }
        guard call.state != .pending, !text.isEmpty else { return nil }
        guard let obj = text.data(using: .utf8).flatMap({ try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }) else { return text }
        return obj["error"] as? String
    }
}

/// One relay in a chat, either direction.
enum RelayEntry: Hashable, Identifiable {
    /// Another agent's message to this chat's agent.
    case received(ChatMessage, ChatRelay)
    /// This chat's agent's message to another: the call that sent it, at `ts`.
    case sent(id: String, call: ToolCall, sent: SentRelay, ts: Double)

    var id: String {
        switch self {
        case .received(let m, _): return m.id
        case .sent(let id, _, _, _): return id
        }
    }

    var ts: Double {
        switch self {
        case .received(let m, _): return m.ts
        case .sent(_, _, _, let ts): return ts
        }
    }

    /// The whole message: what opens under the line, and what Copy takes.
    var body: String {
        switch self {
        case .received(_, let r): return r.body
        case .sent(_, _, let s, _): return s.body
        }
    }
}

/// The notice line's words: a lead ("Received a message from") and the other agent's name, drawn in a stronger ink.
struct RelayLine: Equatable, Sendable {
    var lead: String
    var name: String

    static func received(from: ChatRelay.From) -> RelayLine {
        RelayLine(lead: "Received a message from", name: from.label)
    }

    /// `pending`: the call is still running. `failed`: it was refused or failed (the reason opens under the line).
    static func sent(to name: String, pending: Bool, failed: Bool) -> RelayLine {
        let lead = failed ? "Couldn't send a message to" : pending ? "Sending a message to" : "Sent a message to"
        return RelayLine(lead: lead, name: name)
    }

    /// The whole line as one string (VoiceOver, help).
    var text: String { "\(lead) \(name)" }
}

/// An opened message, cut at its code fences. A message often carries a whole log; the chat's markdown keeps a shell
/// fence as a command block (`ReplyCommands`) but folds any other fence into one wrapped paragraph, so a log lost its
/// lines. `.code` is such a fence (no shell command in it), drawn as-is in a monospace panel; the rest is `.prose`,
/// shell fences included, for the chat's own reply renderer.
enum RelayPart: Hashable, Sendable {
    case prose(String)
    case code(String)

    static func split(_ text: String) -> [RelayPart] {
        guard text.contains("```") else { return [.prose(text)] }
        var out: [RelayPart] = []
        var prose: [String] = []
        var fence: [String]? = nil
        var opener = ""
        func flushProse() {
            let s = prose.joined(separator: "\n").trimmingCharacters(in: .newlines)
            if !s.isEmpty { out.append(.prose(s)) }
            prose = []
        }
        for line in text.components(separatedBy: "\n") {
            let bare = line.trimmingCharacters(in: .whitespaces)
            if var body = fence {
                if bare.hasPrefix("```") {
                    let block = ([opener] + body + [line]).joined(separator: "\n")
                    if ReplyCommands.split(block).contains(where: { if case .command = $0 { return true } else { return false } }) {
                        prose.append(block)
                    } else {
                        flushProse()
                        out.append(.code(body.joined(separator: "\n")))
                    }
                    fence = nil
                } else {
                    body.append(line)
                    fence = body
                }
            } else if bare.hasPrefix("```") {
                opener = line
                fence = []
            } else {
                prose.append(line)
            }
        }
        // A fence never closed: keep what it held as code, so nothing is lost.
        if let body = fence { flushProse(); out.append(.code(body.joined(separator: "\n"))) }
        flushProse()
        return out
    }
}
