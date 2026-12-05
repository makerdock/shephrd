import CryptoKit
import Foundation
import Security

/// What the phone keeps after pairing: where the Mac is, the certificate to pin, and the device token (Keychain only).
/// The phone holds several (one per server, `ConnectionList`), one of them active.
struct Connection: Codable, Equatable, Sendable {
    /// `https://192.168.1.5:4849`.
    var url: URL
    /// SHA-256 of the Mac's certificate (DER), lowercase hex. nil when the Mac serves plain HTTP.
    var fingerprint: String?
    var token: String
    var deviceId: String
    var expiresAt: Double
    /// The server's identity (`LanPairResponse.server`, else `GET /api/server` once connected). nil for a pairing made
    /// before servers had one (the single connection migrated from an older install) until the server answers.
    var server: ServerInfo?
    /// The pairing link's `name`, for a server that sent no `ServerInfo`.
    var name: String?

    /// The key the list matches on: `ServerInfo.id` when known (stable across restarts and IP changes), else the address,
    /// so pairing the same address again replaces the connection rather than adding a second one.
    var id: String { server?.id ?? Self.addressId(url) }

    /// What the Servers menu and the Overview header show.
    var displayName: String { server?.name ?? name ?? url.host ?? "Server" }

    static func addressId(_ url: URL) -> String { "addr:\(url.host ?? url.absoluteString):\(url.port ?? 0)" }
}

/// The servers the phone is paired with, and which one is active. Pure (no Keychain), so its rules stay in one place.
struct ConnectionList: Codable, Equatable, Sendable {
    /// In the order they were paired.
    var connections: [Connection] = []
    var activeId: String?

    var active: Connection? { connections.first { $0.id == activeId } ?? connections.first }

    /// Adds a pairing, or replaces the one for the same server (pairing it again), and makes it active.
    mutating func add(_ c: Connection) {
        // Same server id, or the same address before the server's id was known.
        connections.removeAll { $0.id == c.id || ($0.server == nil && $0.id == Connection.addressId(c.url)) }
        connections.append(c)
        activeId = c.id
    }

    /// Forgets one. Removing the active one activates the first left, or none (the pair screen).
    mutating func remove(_ id: String) {
        connections.removeAll { $0.id == id }
        if activeId == id || !connections.contains(where: { $0.id == activeId }) { activeId = connections.first?.id }
    }

    mutating func activate(_ id: String) {
        if connections.contains(where: { $0.id == id }) { activeId = id }
    }

    /// The server answered `GET /api/server` for the connection `id`: record it (its id may change from the address to
    /// the server's), and drop any other connection to the same server (the same box paired at two addresses keeps the
    /// one that just answered). Returns the connection's id afterwards.
    @discardableResult
    mutating func setServer(_ info: ServerInfo, for id: String) -> String {
        guard let i = connections.firstIndex(where: { $0.id == id }) else { return id }
        let wasActive = activeId == id
        var c = connections[i]
        c.server = info
        connections[i] = c
        connections = connections.enumerated().filter { $0.offset == i || $0.element.id != c.id }.map(\.element)
        if wasActive || !connections.contains(where: { $0.id == activeId }) { activeId = c.id }
        return c.id
    }

    /// Re-pairs `id` in place (the error's or the Servers menu's "Re-pair"): `fresh` (the same server's new pairing)
    /// takes its slot, so the order and the active server stay; where it is, the pinned certificate, the token, the
    /// device and the expiry come from the new pairing, and a server identity or link name it lacks is kept. Returns the
    /// connection's id afterwards (it may move from the address to the server's id), nil when `id` isn't paired.
    @discardableResult
    mutating func replace(_ id: String, with fresh: Connection) -> String? {
        guard let i = connections.firstIndex(where: { $0.id == id }) else { return nil }
        var c = fresh
        c.server = fresh.server ?? connections[i].server
        c.name = fresh.name ?? connections[i].name
        return put(c, at: i)
    }

    /// "Edit address": the same pairing (certificate, token) at another address, for a server that moved (a new IP).
    @discardableResult
    mutating func setAddress(_ url: URL, for id: String) -> String? {
        guard let i = connections.firstIndex(where: { $0.id == id }) else { return nil }
        var c = connections[i]
        c.url = url
        return put(c, at: i)
    }

    /// Writes `c` at `i`, drops any other entry for the same server, and keeps the active one active.
    private mutating func put(_ c: Connection, at i: Int) -> String {
        let wasActive = activeId == connections[i].id || active?.id == connections[i].id
        connections[i] = c
        connections = connections.enumerated().filter { $0.offset == i || $0.element.id != c.id }.map(\.element)
        if wasActive { activeId = c.id }
        return c.id
    }

    /// The list for an install that only had the single pairing (before several servers): that one, active.
    static func migrating(_ legacy: Connection?) -> ConnectionList {
        guard let legacy else { return ConnectionList() }
        return ConnectionList(connections: [legacy], activeId: legacy.id)
    }
}

/// A `shephrd-mobile://pair?url=…&code=…&fp=…&name=…` link, from the Mac's QR code, the clipboard, or typed by hand.
/// `name` (the server's name) is optional: older servers don't send it.
struct PairLink: Equatable, Sendable {
    var url: URL
    var code: String
    var fingerprint: String?
    var name: String?

    init(url: URL, code: String, fingerprint: String?, name: String? = nil) {
        self.url = url
        self.code = code
        self.fingerprint = fingerprint
        self.name = name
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
        let name = items.first(where: { $0.name == "name" })?.value.flatMap { $0.isEmpty ? nil : $0 }
        self.init(url: url, code: code, fingerprint: fp, name: name)
    }

    static let fullScopeRefusal = "That's a full-access link for the Mac app (shephrd://). On the server, make a phone pairing code (shephrd-mobile://) instead."

    /// Why a link the phone can't use was refused, when it can say: a `shephrd://` link pairs a Mac with full access.
    static func refusal(_ link: URL) -> String? {
        link.scheme?.lowercased() == "shephrd" ? fullScopeRefusal : nil
    }
}

/// The pairings in the Keychain (this device only, available after first unlock so the app can reconnect): the whole
/// `ConnectionList`, tokens included, as one item (account `connections`). An install from before several servers kept
/// one `Connection` under account `connection`; `load()` moves it into the list on first launch, so it needs no re-pair.
enum ConnectionStore {
    private static let service = "app.shephrd.mobile"
    /// The single pairing of older installs.
    private static let legacyAccount = "connection"
    private static let account = "connections"

    static func load() -> ConnectionList {
        if let data = read(account), let list = try? JSONDecoder().decode(ConnectionList.self, from: data) { return list }
        let legacy = read(legacyAccount).flatMap { try? JSONDecoder().decode(Connection.self, from: $0) }
        let list = ConnectionList.migrating(legacy)
        // Only drop the old item once the list holds it.
        if legacy != nil, save(list) { delete(legacyAccount) }
        return list
    }

    /// False when the Keychain refused it (an unsigned build has no Keychain access): the pairings then last only
    /// until the app quits.
    @discardableResult
    static func save(_ list: ConnectionList) -> Bool {
        delete(account)
        if list.connections.isEmpty { return true }
        guard let data = try? JSONEncoder().encode(list) else { return false }
        let item: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
            kSecValueData as String: data,
        ]
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    private static func read(_ account: String) -> Data? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
            kSecReturnData as String: true,
        ]
        var out: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return data
    }

    private static func delete(_ account: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: account,
        ]
        SecItemDelete(query as CFDictionary)
    }
}
