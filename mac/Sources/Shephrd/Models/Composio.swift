import Foundation

// Swift mirrors of packages/shared/src/composio.ts: outside apps through Composio (docs/API.md "Composio").
// Compiled into both the Mac app and the iOS app (mobile/project.yml), like Lan.swift: keep it Foundation-only.
// None of these ever carry the Composio API key; it stays on the server.

/// An app the user connected (a Composio connected account).
struct ComposioConnection: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var toolkit: String
    var name: String?
    /// The app's logo (https), or nil.
    var logo: String?
    /// `ACTIVE`, `INITIATED`, `INITIALIZING`, `EXPIRED`… Only `ACTIVE` works.
    var status: String
    var createdAt: Double?

    var isActive: Bool { status == "ACTIVE" }
    var displayName: String { name ?? toolkit }
    /// Signing in was started (a Connect link) but not finished.
    var isPending: Bool { status == "INITIATED" || status == "INITIALIZING" }
    /// "Connected", "Waiting for sign-in", or Composio's status in words ("Expired").
    var statusText: String { isActive ? "Connected" : isPending ? "Waiting for sign-in" : status.capitalized }
}

/// One app in Composio's catalog (`GET /api/composio/toolkits`).
struct ComposioToolkit: Codable, Hashable, Identifiable, Sendable {
    struct Connection: Codable, Hashable, Sendable {
        var id: String
        var status: String
    }

    var slug: String
    var name: String
    var logo: String?
    var description: String?
    @DefaultEmpty var authSchemes: [String] = []
    var noAuth: Bool
    var connection: Connection?

    var id: String { slug }
    var isConnected: Bool { connection?.status == "ACTIVE" }
    /// How you sign in: "No sign-in", "OAuth", "API key"…
    var authLabel: String {
        if noAuth { return "No sign-in needed" }
        // No Composio-managed sign-in: Composio's page asks for the app's own API key or login.
        if authSchemes.isEmpty { return "Your API key" }
        let labels = authSchemes.map { s -> String in
            switch s {
            case "OAUTH2", "OAUTH1": return "OAuth"
            case "API_KEY": return "API key"
            case "BEARER_TOKEN": return "Token"
            case "BASIC": return "Password"
            default: return s.replacingOccurrences(of: "_", with: " ").capitalized
            }
        }
        return Array(NSOrderedSet(array: labels)).compactMap { $0 as? String }.joined(separator: " · ")
    }
}

/// `GET /api/composio/toolkits?search=&cursor=`.
struct ComposioToolkitPage: Codable, Hashable, Sendable {
    @DefaultEmpty var items: [ComposioToolkit] = []
    var nextCursor: String?
    var total: Int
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
    /// `file` (set here), `env` (`COMPOSIO_API_KEY` in the server's environment) or `env-file` (in `envFile`).
    var keySource: String?
    /// `~/.shephrd/.env`: where `COMPOSIO_API_KEY=` can go instead of pasting it here.
    var envFile: String?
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

    /// Working connections first, then pending ones, each by name.
    var sortedConnections: [ComposioConnection] {
        connections.sorted { a, b in
            a.isActive != b.isActive ? a.isActive : a.displayName.localizedCaseInsensitiveCompare(b.displayName) == .orderedAscending
        }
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
