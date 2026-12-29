import Foundation

// Swift mirrors of packages/shared/src/lan.ts: phone access over the same Wi-Fi (docs/API.md "Phone access (LAN)").
// Compiled into both the Mac app and the iOS app (mobile/project.yml), like Wire.swift and RichUI.swift.

/// What a device token may reach on the LAN listener (`LanScope` in lan.ts): `phone`, the narrow allowlist, or
/// `full`, every `/api` route but `PUT /api/lan` (a Mac driving a remote server; 14-day token, audit-logged writes).
/// Kept as a string so an unknown value never fails a whole `LanStatus`; nil (an older server) reads as `phone`.
enum LanScope {
    static let phone = "phone"
    static let full = "full"
}

/// A paired device (a phone, or a Mac with a full-scope token). Only a hash of its token is stored on the server.
struct LanDevice: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var name: String
    var createdAt: Double
    var lastSeenAt: Double?
    /// When the token lapses if the device goes unused (ms since 1970). The server pushes it 90 days past every use, so
    /// it only passes for a device nobody uses.
    var expiresAt: Double
    var revokedAt: Double?
    /// `LanScope.phone` or `LanScope.full`; nil from a server older than device scopes.
    var scope: String?
    /// Set (epoch ms) when the server's address or certificate changed after this phone paired: it has to pair again.
    var needsRepairAt: Double?

    var needsRepair: Bool { needsRepairAt != nil }
    var isFullScope: Bool { scope == LanScope.full }

    func isActive(now: Date = Date()) -> Bool {
        revokedAt == nil && expiresAt > now.timeIntervalSince1970 * 1000
    }
}

/// The open pairing: a single-use code (5 minutes) and the link its QR code holds: `shephrd-mobile://pair?url&code&fp&name`
/// for a phone code, `shephrd://pair?…` (same parameters) for a full-scope one (the Mac app).
struct LanPairing: Codable, Hashable, Sendable {
    var code: String
    var expiresAt: Double
    var link: String
    /// The scope the code redeems into (nil from an older server: phone).
    var scope: String?

    /// `ABCDE-FGHJK`.
    var displayCode: String { code.count == 10 ? "\(code.prefix(5))-\(code.suffix(5))" : code }
}

/// `GET /api/lan` (localhost only).
struct LanStatus: Codable, Hashable, Sendable {
    var enabled: Bool
    var listening: Bool
    var url: String?
    var host: String?
    var port: Int
    var tls: Bool
    var fingerprint: String?
    var error: String?
    var pairing: LanPairing?
    @DefaultEmpty var devices: [LanDevice] = []
    @DefaultEmpty var allowlist: [String] = []
    /// Optional so an older server (no `remote`) still decodes.
    var remote: LanRemote?
}

/// `LanStatus.remote`: how a server on a remote box is reached (Tailscale).
struct LanRemote: Codable, Hashable, Sendable {
    /// The bound address when it came from `SHEPHRD_REMOTE_HOST` or Tailscale, not the LAN.
    var host: String?
    @DefaultEmpty var hostnames: [String] = []
}

struct LanSettingsRequest: Encodable, Sendable {
    var enabled: Bool
}

/// `POST /api/lan/pairing`: `scope` defaults to phone when nil.
struct LanPairingRequest: Encodable, Sendable {
    var scope: String?
}

/// `POST /lan/pair` on the LAN listener.
struct LanPairRequest: Encodable, Sendable {
    var code: String
    var deviceName: String
}

struct LanPairResponse: Codable, Hashable, Sendable {
    var token: String
    var deviceId: String
    var expiresAt: Double
    var scope: String?
    /// Which server the device paired with; nil from a server older than `GET /api/server`.
    var server: ServerInfo?
}

/// `GET /api/server` (packages/shared/src/server.ts): which Shephrd server this is. `id` is a UUID kept in the server's
/// data dir, stable across restarts and IP changes, so a connection can be matched to its server by it.
struct ServerInfo: Codable, Hashable, Sendable {
    var id: String
    /// `SHEPHRD_SERVER_NAME`, else the hostname.
    var name: String
    var hostname: String
    /// `darwin` or `linux` (`process.platform`).
    var os: String
    var version: String
    /// nil when herdr is missing on the server.
    var herdrVersion: String?
    /// nil on a server from before API levels.
    var api: ApiCompat?
    /// Hash of the host's machine id; nil on an older server.
    var hostId: String?
    /// Set when another Shephrd server runs on the same host; a warning, never a refusal.
    var hostWarning: String?
}

/// What a server works with (packages/shared/src/server.ts); the app's side is `AppCompat`.
struct ApiCompat: Codable, Hashable, Sendable {
    /// What the server offers.
    var level: Int
    /// The oldest app level it still works with.
    var minApp: Int
}

/// `GET /api/lan/me` on the LAN listener.
struct LanMe: Codable, Hashable, Sendable {
    var deviceId: String
    var name: String
    var expiresAt: Double
    var scope: String?
    var push: LanPush?
}

/// `POST /api/lan/push` (LAN listener): the calling device's APNs token and mute switch; only the fields sent change,
/// `token: nil` sent explicitly is not expressible here, so forgetting a token is `LanPushRequest(forget: true)`.
struct LanPushRequest: Encodable, Sendable {
    var token: String?
    var environment: String?
    var muted: Bool?
    var forget = false

    private enum Keys: String, CodingKey { case token, environment, muted }

    func encode(to encoder: Encoder) throws {
        var c = encoder.container(keyedBy: Keys.self)
        if forget { try c.encodeNil(forKey: .token) } else { try c.encodeIfPresent(token, forKey: .token) }
        try c.encodeIfPresent(environment, forKey: .environment)
        try c.encodeIfPresent(muted, forKey: .muted)
    }
}

/// The calling device's push settings (`POST /api/lan/push`, `LanMe.push`). `configured`: the Mac has an APNs key.
struct LanPush: Codable, Hashable, Sendable {
    var registered: Bool
    var muted: Bool
    var configured: Bool
}
