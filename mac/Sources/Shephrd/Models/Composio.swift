import Foundation

// Swift mirrors of packages/shared/src/composio.ts: outside apps through Composio (docs/API.md "Composio").
// Compiled into both the Mac app and the iOS app (mobile/project.yml), like Lan.swift: keep it Foundation-only.
// None of these ever carry the Composio API key; it stays on the server.

/// An app the user connected (a Composio connected account).
struct ComposioConnection: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var toolkit: String
    /// `ACTIVE`, `INITIATED`, `EXPIRED`… Only `ACTIVE` works.
    var status: String
    var createdAt: Double?

    var isActive: Bool { status == "ACTIVE" }
}

/// A featured app the settings offer a Connect button for.
struct ComposioApp: Codable, Hashable, Identifiable, Sendable {
    var slug: String
    var name: String
    var connected: Bool

    var id: String { slug }
}

/// A Workspace, and whether its Sessions get the Composio tools.
struct ComposioWorkspace: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var name: String
    var sessions: Bool
}

/// `GET /api/composio` (localhost, and read-only over the LAN listener).
struct ComposioStatus: Codable, Hashable, Sendable {
    var configured: Bool
    /// `file` (set here) or `env` (`COMPOSIO_API_KEY` on the server, not editable from the app).
    var keySource: String?
    var userId: String
    @DefaultEmpty var apps: [ComposioApp] = []
    @DefaultEmpty var connections: [ComposioConnection] = []
    @DefaultEmpty var workspaces: [ComposioWorkspace] = []
    var error: String?

    /// Connections to apps outside the featured list.
    var otherConnections: [ComposioConnection] {
        let featured = Set(apps.map(\.slug))
        return connections.filter { !featured.contains($0.toolkit) }
    }
}

struct ComposioKeyRequest: Encodable, Sendable {
    var apiKey: String
}

struct ComposioConnectRequest: Encodable, Sendable {
    var toolkit: String
}

struct ComposioConnectResponse: Codable, Hashable, Sendable {
    var redirectUrl: String
}

struct ComposioWorkspaceRequest: Encodable, Sendable {
    var sessions: Bool
}
