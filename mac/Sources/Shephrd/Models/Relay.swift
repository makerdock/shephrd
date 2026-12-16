import Foundation

// A message one agent sent another, drawn as its own block in both apps (Foundation only: the iPhone compiles this file
// too, mobile/project.yml). Two directions, one element:
// - in the receiver's chat, the turn the server marked `ChatMessage.relay` ("Workspace agent → Mirror reattach");
// - in the sender's chat, the tool call that sent it (`send_to_session`, `message_project`), with the message itself.
// The block shows the body folded to a preview (`RelayClamp`); "Show more" opens it all, and the whole text is what is
// selected and copied.

extension ChatRelay.From {
    /// The sender's name in the block's header.
    var label: String {
        switch self {
        case .workspaceAgent: return "Workspace agent"
        case .projectAgent: return "Project agent"
        case .unknown: return "Another agent"
        }
    }

    /// The SF Symbol before it.
    var symbol: String {
        switch self {
        case .workspaceAgent: return "square.stack.3d.up"
        case .projectAgent: return "point.3.connected.trianglepath.dotted"
        case .unknown: return "person.2"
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
}

/// How long a relay shows folded. A Workspace agent's message can run to a page (a whole plan addition, a pasted log):
/// the block shows its first lines and "Show more"; selecting or copying always takes the whole text.
enum RelayClamp {
    /// Lines shown folded, blank ones included.
    static let lines = 4
    /// Characters shown folded: about four lines at the block's width.
    static let characters = 320

    /// The folded text: at most `lines` lines and `characters` characters, cut at a word where there is one, with "…".
    /// A code fence the cut leaves open is closed, so the preview still renders as code. Nil when the whole body fits.
    static func preview(_ body: String) -> String? {
        let all = body.split(separator: "\n", omittingEmptySubsequences: false)
        var kept: [String] = []
        var used = 0
        var cut = false
        for line in all {
            if kept.count == lines { cut = true; break }
            let room = characters - used
            if line.count > room {
                let part = wordPrefix(line, room)
                if !part.isEmpty { kept.append(part) }
                cut = true
                break
            }
            kept.append(String(line))
            used += line.count + 1
        }
        guard cut else { return nil }
        while let last = kept.last, last.trimmingCharacters(in: .whitespaces).isEmpty { kept.removeLast() }
        guard !kept.isEmpty else { return "…" }
        let fences = kept.filter { $0.trimmingCharacters(in: .whitespaces).hasPrefix("```") }.count
        if fences % 2 == 1 {
            // Inside a code block: the ellipsis goes on its own line, then the fence closes.
            return kept.joined(separator: "\n") + "\n…\n```"
        }
        // "…to rebase." + "…" reads as four dots: a sentence end before the cut gives way to the ellipsis.
        var out = kept.joined(separator: "\n").trimmingCharacters(in: .whitespaces)
        while let last = out.last, ".,;:".contains(last) { out.removeLast() }
        return out + "…"
    }

    /// The first `n` characters of `line`, cut back to the last space when that leaves most of it (a long URL or hash
    /// with no space is cut where it is).
    static func wordPrefix(_ line: Substring, _ n: Int) -> String {
        guard n > 0 else { return "" }
        let head = line.prefix(n)
        if let space = head.lastIndex(of: " "), head.distance(from: head.startIndex, to: space) > n / 2 {
            return String(head[..<space]).trimmingCharacters(in: .whitespaces)
        }
        return String(head)
    }
}
