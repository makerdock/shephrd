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

/// One row of `GET /api/public-host/artifacts?workspace=` (`WorkspaceArtifactItem`).
struct WorkspaceArtifactItem: Codable, Hashable, Sendable {
    var artifact: Artifact
    /// Comments viewers left on the public host.
    var commentCount: Int
    /// The entry page is gone from the artifact's folder.
    var missing: Bool
    /// `<host url>/a/<id>` while the public host runs.
    var publicUrl: String?
}

/// `GET /api/public-host/artifacts?workspace=<id>` (`WorkspaceArtifacts`): localhost or a full-scope LAN token.
struct WorkspaceArtifacts: Codable, Hashable, Sendable {
    var publicHostRunning: Bool
    @DefaultEmpty var items: [WorkspaceArtifactItem] = []
}
