import Foundation

/// `packages/shared/src/takeover.ts`: taking over a Session's real terminal (`/api/agents/:paneId/takeover*`).
struct TakeoverCursor: Codable, Equatable, Sendable {
    var x: Int
    var y: Int
    var visible: Bool
}

/// Who may type: `holder` is a window's own client id, nil when nobody drives.
struct TakeoverWriter: Codable, Equatable, Sendable {
    var holder: String?
    var since: Double?
}

/// One frame of `GET /agents/:paneId/takeover/stream`.
enum TakeoverEvent: Decodable, Equatable, Sendable {
    case hello(runner: String, writer: TakeoverWriter)
    /// The whole screen: `lines` has `rows` entries, text with SGR escapes only.
    case screen(seq: Int, cols: Int, rows: Int, cursor: TakeoverCursor, lines: [String])
    case writer(TakeoverWriter, reason: String)
    case closed(reason: String)

    private enum Keys: String, CodingKey { case type, runner, writer, seq, cols, rows, cursor, lines, reason }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: Keys.self)
        switch try c.decode(String.self, forKey: .type) {
        case "hello": self = .hello(runner: try c.decode(String.self, forKey: .runner), writer: try c.decode(TakeoverWriter.self, forKey: .writer))
        case "screen":
            self = .screen(seq: try c.decode(Int.self, forKey: .seq), cols: try c.decode(Int.self, forKey: .cols), rows: try c.decode(Int.self, forKey: .rows),
                           cursor: try c.decode(TakeoverCursor.self, forKey: .cursor), lines: try c.decode([String].self, forKey: .lines))
        case "writer": self = .writer(try c.decode(TakeoverWriter.self, forKey: .writer), reason: try c.decodeIfPresent(String.self, forKey: .reason) ?? "")
        case "closed": self = .closed(reason: try c.decodeIfPresent(String.self, forKey: .reason) ?? "closed")
        default: throw DecodingError.dataCorruptedError(forKey: .type, in: c, debugDescription: "unknown takeover event")
        }
    }
}

struct TakeoverClaimRequest: Encodable { var clientId: String; var force: Bool }
struct TakeoverClaim: Decodable, Equatable, Sendable { var lease: String; var writer: TakeoverWriter }
struct TakeoverInputRequest: Encodable { var lease: String; var data: String }
struct TakeoverReleaseRequest: Encodable { var lease: String }
