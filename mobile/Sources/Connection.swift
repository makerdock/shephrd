import CryptoKit
import Foundation
import Security

/// What the phone keeps after pairing: where the Mac is, the certificate to pin, and the device token (Keychain only).
struct Connection: Codable, Equatable, Sendable {
    /// `https://192.168.1.5:4849`.
    var url: URL
    /// SHA-256 of the Mac's certificate (DER), lowercase hex. nil when the Mac serves plain HTTP.
    var fingerprint: String?
    var token: String
    var deviceId: String
    var expiresAt: Double
}

/// A `shephrd-mobile://pair?url=…&code=…&fp=…` link, from the Mac's QR code, the clipboard, or typed by hand.
struct PairLink: Equatable, Sendable {
    var url: URL
    var code: String
    var fingerprint: String?

    init(url: URL, code: String, fingerprint: String?) {
        self.url = url
        self.code = code
        self.fingerprint = fingerprint
    }

    init?(_ link: URL) {
        guard link.scheme == "shephrd-mobile", link.host == "pair",
              let items = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems,
              let raw = items.first(where: { $0.name == "url" })?.value, let url = URL(string: raw),
              url.scheme == "https" || url.scheme == "http",
              let code = items.first(where: { $0.name == "code" })?.value, !code.isEmpty
        else { return nil }
        let fp = items.first(where: { $0.name == "fp" })?.value?.lowercased()
        // A link without a fingerprint may only be plain HTTP: never trust an unpinned self-signed certificate.
        if url.scheme == "https" && fp == nil { return nil }
        self.init(url: url, code: code, fingerprint: fp)
    }
}

/// The pairing in the Keychain (this device only, available after first unlock so the app can reconnect).
enum ConnectionStore {
    private static let service = "app.shephrd.mobile"
    private static let account = "connection"

    static func load() -> Connection? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
        ]
        var out: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return try? JSONDecoder().decode(Connection.self, from: data)
    }

    /// False when the Keychain refused it (an unsigned build has no Keychain access): the pairing then lasts only
    /// until the app quits.
    @discardableResult
    static func save(_ c: Connection) -> Bool {
        clear()
        guard let data = try? JSONEncoder().encode(c) else { return false }
        let item: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: data,
        ]
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    static func clear() {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}
