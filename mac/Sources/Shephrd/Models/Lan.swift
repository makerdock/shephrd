import Foundation

// Swift mirrors of packages/shared/src/lan.ts: phone access over the same Wi-Fi (docs/API.md "Phone access (LAN)").
// Compiled into both the Mac app and the iOS app (mobile/project.yml), like Wire.swift and RichUI.swift.

/// A paired phone. Only a hash of its token is stored on the Mac.
struct LanDevice: Codable, Hashable, Identifiable, Sendable {
    var id: String
    var name: String
    var createdAt: Double
    var lastSeenAt: Double?
    var expiresAt: Double
    var revokedAt: Double?

    func isActive(now: Date = Date()) -> Bool {
        revokedAt == nil && expiresAt > now.timeIntervalSince1970 * 1000
    }
}

/// The open pairing: a single-use code (5 minutes) and the `shephrd-mobile://pair?…` link its QR code holds.
struct LanPairing: Codable, Hashable, Sendable {
    var code: String
    var expiresAt: Double
    var link: String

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

/// `POST /lan/pair` on the LAN listener.
struct LanPairRequest: Encodable, Sendable {
    var code: String
    var deviceName: String
}

struct LanPairResponse: Codable, Hashable, Sendable {
    var token: String
    var deviceId: String
    var expiresAt: Double
}

/// `GET /api/lan/me` on the LAN listener.
struct LanMe: Codable, Hashable, Sendable {
    var deviceId: String
    var name: String
    var expiresAt: Double
}
