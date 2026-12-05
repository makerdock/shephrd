import Foundation

// Swift mirrors of packages/shared/src/public-host.ts: the public artifact host (docs/API.md "Public artifact host").

/// `GET /api/public-host` (localhost only: it carries the viewer password).
struct PublicHostStatus: Codable, Hashable, Sendable {
    var enabled: Bool
    var running: Bool
    var port: Int
    /// Where viewers open it, best first.
    @DefaultEmpty var urls: [String] = []
    /// The one viewer password; nil until the host has been turned on once.
    var password: String?
    var error: String?
    var commentsToday: Int
}

/// `PUT /api/public-host`: either field alone.
struct PublicHostUpdate: Encodable, Sendable {
    var enabled: Bool?
    var regeneratePassword: Bool?
}
