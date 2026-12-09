import Foundation

/// `packages/shared/src/terminal.ts`: a shell on the machine running the Shephrd server (`/api/terminals`).
struct TerminalInfo: Codable, Hashable, Sendable {
    var id: String
    /// Where the shell is now.
    var cwd: String
    var shell: String
    /// The server user's home folder, for `~`.
    var home: String
    var running: Bool
    /// Exit code of the last finished command.
    var exit: Int?
    var createdAt: Double
    /// The newest output chunk; a reconnect asks for `since=<seq>`.
    var seq: Int
    /// The Workspace whose tab this shell is.
    var workspaceId: String?
}

/// One frame of `GET /api/terminals/:id/stream`.
enum TerminalEvent: Decodable, Equatable, Sendable {
    /// First frame; `truncated` = the server's scrollback no longer reaches back to `since`.
    case hello(TerminalInfo, truncated: Bool)
    case output(seq: Int, text: String)
    case state(running: Bool, cwd: String, exit: Int?, command: String?)
    case closed(reason: String)

    private enum Keys: String, CodingKey { case type, info, truncated, seq, text, running, cwd, exit, command, reason }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        switch try c.decode(String.self, forKey: .type) {
        case "hello": self = .hello(try c.decode(TerminalInfo.self, forKey: .info), truncated: try c.decodeIfPresent(Bool.self, forKey: .truncated) ?? false)
        case "output": self = .output(seq: try c.decode(Int.self, forKey: .seq), text: try c.decode(String.self, forKey: .text))
        case "state": self = .state(running: try c.decode(Bool.self, forKey: .running), cwd: try c.decode(String.self, forKey: .cwd),
                                    exit: try c.decodeIfPresent(Int.self, forKey: .exit), command: try c.decodeIfPresent(String.self, forKey: .command))
        case "closed": self = .closed(reason: try c.decodeIfPresent(String.self, forKey: .reason) ?? "closed")
        default: throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "unknown terminal event")
        }
    }
}

struct TerminalCreateRequest: Encodable { var cwd: String?; var workspaceId: String? }
struct TerminalRunRequest: Encodable { var command: String }
