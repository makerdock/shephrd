import Foundation

/// `GET /api/dev/logs` (packages/shared `DevLogPage`): the server's own log, read-only, for the Dev screen's Server logs tab.
enum DevLogLevel: String, Codable, CaseIterable, Sendable, Comparable {
    case debug, info, warn, error

    /// Four columns in the log: DBUG INFO WARN ERR.
    var tag: String { switch self { case .debug: "DBUG"; case .info: "INFO"; case .warn: "WARN"; case .error: "ERR" } }

    private var rank: Int { switch self { case .debug: 0; case .info: 1; case .warn: 2; case .error: 3 } }
    static func < (a: DevLogLevel, b: DevLogLevel) -> Bool { a.rank < b.rank }
}

struct DevLogEntry: Codable, Hashable, Identifiable, Sendable {
    var seq: Int
    /// ms epoch on the server.
    var ts: Double
    var level: DevLogLevel
    var text: String
    /// The `X-Request-Id` of the request being served when the server logged it.
    var requestId: String?

    var id: Int { seq }
}

struct DevLogPage: Codable, Hashable, Sendable {
    var entries: [DevLogEntry]
    var next: Int
    /// The server's buffer already dropped lines after what was asked for.
    var gap: Bool
}
