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
