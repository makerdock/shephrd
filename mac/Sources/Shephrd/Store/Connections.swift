import Foundation
import Observation
import Security

/// The servers this Mac can drive (plan D6). "This Mac" (the local server,
/// `APIClient.defaultBaseURL`) is first and can't be removed, except in client mode (`MacMode`), where it isn't listed; remote boxes are added by redeeming a full-scope
/// `shephrd://pair?url&code&fp&name` link (`ServerPairing`) and persisted: the list (no secrets) in UserDefaults, each
/// token in the login Keychain only (`KeychainVault`). Each window picks its own server (`StoreRegistry`, one `AppStore`
/// per server); `activeId` is the server of the window used last, where a window without a saved server opens.

/// One server the Mac can connect to.
struct ServerConnection: Codable, Hashable, Identifiable, Sendable {
    /// The id of "This Mac".
    static let localId = "local"

    /// `ServerInfo.id` for a paired server (stable across restarts and IP changes); `localId` for This Mac.
    var id: String
    /// What the switcher shows: `ServerInfo.name` (or the link's `name`), "This Mac" for the local server.
    var name: String
    /// The API root: `http://127.0.0.1:4848/api` locally, `<listener url>/api` for a remote server.
    var baseURL: URL
    /// SHA-256 (DER, lowercase hex) of the remote listener's certificate, from the pairing link. nil with plain HTTP.
    var fingerprint: String?
    /// The device id the server issued (its device list shows this Mac under it).
    var deviceId: String?
    /// When the token stops working (ms since 1970).
    var expiresAt: Double?
    /// The server's identity from the pairing (`LanPairResponse.server`).
    var server: ServerInfo?
    /// The server refused the token (401): the switcher asks to pair again, and nothing retries meanwhile.
    var needsRepair = false

    var isRemote: Bool { id != Self.localId }

    /// `host:port`, for the switcher's second line.
    var hostLabel: String {
        let host = baseURL.host ?? baseURL.absoluteString
        return baseURL.port.map { "\(host):\($0)" } ?? host
    }

    /// The local server: `SHEPHRD_URL` / `SHEPHRD_PORT` as before, else `http://127.0.0.1:4848/api`.
    static var thisMac: ServerConnection {
        ServerConnection(id: localId, name: "This Mac", baseURL: APIClient.defaultBaseURL)
    }

    /// The token has passed `expiresAt`.
    func isExpired(now: Date = Date()) -> Bool {
        guard let expiresAt else { return false }
        return expiresAt <= now.timeIntervalSince1970 * 1000
    }

    /// The switcher's expiry warning: within `PairExpiry.warnDays`, or past it. Nil for This Mac.
    func expiry(now: Date = Date()) -> PairExpiry? { isRemote ? PairExpiry.of(expiresAt, now: now) : nil }

    /// Ask to pair again: the server refused the token, or it has run out.
    var wantsRepair: Bool { needsRepair || (isRemote && isExpired()) }

    /// This connection re-paired from `fresh` (the same server's new pairing): the id and name stay, so the windows and
    /// Workspaces keyed on it are untouched; where it is (URL), the pinned certificate, the device, the expiry and the
    /// server's identity come from the new pairing.
    func repaired(from fresh: ServerConnection) -> ServerConnection {
        var c = self
        c.baseURL = fresh.baseURL
        c.fingerprint = fresh.fingerprint
        c.deviceId = fresh.deviceId
        c.expiresAt = fresh.expiresAt
        c.server = fresh.server ?? server
        c.needsRepair = false
        return c
    }
}

// MARK: - Tokens

/// Where device tokens are kept, by connection id. `KeychainVault` in the app; tests use `MemoryVault`.
protocol TokenVault: AnyObject {
    func token(for id: String) -> String?
    @discardableResult func setToken(_ token: String, for id: String) -> Bool
    func removeToken(for id: String)
}

/// Generic passwords in the login Keychain: service `dev.shephrd.mac.server`, account = the connection id. A SwiftPM
/// build without a keychain-access-groups entitlement still reads and writes the login keychain.
final class KeychainVault: TokenVault {
    static let service = "dev.shephrd.mac.server"

    private func query(_ id: String) -> [String: Any] {
        [kSecClass as String: kSecClassGenericPassword, kSecAttrService as String: Self.service, kSecAttrAccount as String: id]
    }

    func token(for id: String) -> String? {
        var q = query(id)
        q[kSecReturnData as String] = true
        q[kSecMatchLimit as String] = kSecMatchLimitOne
        var out: CFTypeRef?
        guard SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    @discardableResult
    func setToken(_ token: String, for id: String) -> Bool {
        removeToken(for: id)
        var item = query(id)
        item[kSecValueData as String] = Data(token.utf8)
        item[kSecAttrLabel as String] = "Shephrd server token"
        item[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlock
        return SecItemAdd(item as CFDictionary, nil) == errSecSuccess
    }

    func removeToken(for id: String) {
        SecItemDelete(query(id) as CFDictionary)
    }
}

/// Tokens in memory: unit tests, and a fallback nothing else uses.
final class MemoryVault: TokenVault {
    private(set) var tokens: [String: String] = [:]
    func token(for id: String) -> String? { tokens[id] }
    @discardableResult func setToken(_ token: String, for id: String) -> Bool { tokens[id] = token; return true }
    func removeToken(for id: String) { tokens[id] = nil }
}

// MARK: - The pairing link

/// `shephrd://pair?url=<listener>&code=<code>&fp=<sha-256>&name=<server name>`, built by `server/src/lan/link.ts` for a
/// full-scope code (`shephrd-mobile://pair…` is the iPhone's and isn't accepted here). An `https` URL without `fp` is
/// refused: a self-signed certificate is pinned from the link, never trusted on first use.
struct ServerPairLink: Equatable, Sendable {
    /// The listener root, `https://100.101.102.103:4849`.
    var url: URL
    var code: String
    var fingerprint: String?
    var name: String?

    init(url: URL, code: String, fingerprint: String?, name: String?) {
        self.url = url
        self.code = code
        self.fingerprint = fingerprint
        self.name = name
    }

    init?(_ link: URL) {
        guard link.scheme?.lowercased() == "shephrd", link.host?.lowercased() == "pair",
              let items = URLComponents(url: link, resolvingAgainstBaseURL: false)?.queryItems,
              let raw = items.first(where: { $0.name == "url" })?.value, let url = URL(string: raw),
              let scheme = url.scheme?.lowercased(), scheme == "https" || scheme == "http", url.host?.isEmpty == false,
              let code = items.first(where: { $0.name == "code" })?.value?.trimmingCharacters(in: .whitespaces), !code.isEmpty
        else { return nil }
        let fp = items.first(where: { $0.name == "fp" })?.value?.lowercased().replacingOccurrences(of: ":", with: "")
        let fingerprint = (fp?.isEmpty ?? true) ? nil : fp
        if scheme == "https" && fingerprint == nil { return nil }
        let name = items.first(where: { $0.name == "name" })?.value.flatMap { $0.isEmpty ? nil : $0 }
        self.init(url: url, code: code, fingerprint: fingerprint, name: name)
    }

    /// A link pasted as text: trims whitespace and surrounding quotes or angle brackets.
    init?(text: String) {
        let t = text.trimmingCharacters(in: CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: "\"'<>")))
        guard let u = URL(string: t) else { return nil }
        self.init(u)
    }

    /// The listener's API root (`<url>/api`).
    var apiURL: URL { url.appendingPathComponent("api") }
    /// `POST <url>/lan/pair`: the one route on the listener without a token.
    var pairURL: URL { url.appendingPathComponent("lan").appendingPathComponent("pair") }
}

// MARK: - Redeeming a link

enum ServerPairing {
    enum Failure: LocalizedError, Equatable {
        case badLink
        case certificateMismatch
        case phoneLink
        case refused(status: Int, message: String)
        case unreadable

        var errorDescription: String? {
            switch self {
            case .badLink: return "That isn't a Shephrd server pairing link (shephrd://pair?url=…&code=…)."
            case .certificateMismatch:
                return "The server's certificate doesn't match the pairing link. Nothing was sent; check the link and the address."
            case .phoneLink: return "That code pairs an iPhone. For a Mac, run this on the server: shephrd pair --scope full (or, in its Shephrd folder: npm run pair -- --scope full)."
            case .refused(let status, let message): return "The server refused the pairing (HTTP \(status)): \(message)"
            case .unreadable: return "Couldn't read the server's answer to the pairing."
            }
        }
    }

    /// The name the server lists this Mac under.
    static var deviceName: String { Host.current().localizedName ?? "Mac" }

    /// `POST <url>/lan/pair {code, deviceName}` over a session that pins `link.fingerprint`. Returns the connection to add
    /// and its token. A `phone`-scope answer (or one without a scope) is refused: that token couldn't drive the server.
    static func redeem(_ link: ServerPairLink, deviceName: String = ServerPairing.deviceName,
                       session: URLSession? = nil) async throws -> (ServerConnection, String) {
        let session = session ?? APIClient.makeSession(fingerprint: link.fingerprint, pinned: true, configuration: .ephemeral)
        defer { session.finishTasksAndInvalidate() }
        var req = URLRequest(url: link.pairURL)
        req.httpMethod = "POST"
        req.timeoutInterval = APIClient.timeout
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONEncoder().encode(LanPairRequest(code: link.code, deviceName: deviceName))
        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: req)
        } catch let error as URLError where Self.isPinFailure(error) {
            throw Failure.certificateMismatch
        }
        guard let http = response as? HTTPURLResponse else { throw Failure.unreadable }
        guard (200..<300).contains(http.statusCode) else {
            struct ErrorBody: Decodable { var error: String? }
            let message = (try? JSONDecoder().decode(ErrorBody.self, from: data))?.error ?? String(data: data, encoding: .utf8) ?? ""
            throw Failure.refused(status: http.statusCode, message: message)
        }
        guard let pair = try? JSONDecoder().decode(LanPairResponse.self, from: data) else { throw Failure.unreadable }
        return (try connection(from: pair, link: link), pair.token)
    }

    /// The connection a pairing answer describes. Pure, for the tests.
    static func connection(from pair: LanPairResponse, link: ServerPairLink) throws -> ServerConnection {
        guard pair.scope == LanScope.full else { throw Failure.phoneLink }
        // A server older than `ServerInfo` has no id: key it by its address, so re-pairing it replaces this one.
        let id = pair.server?.id ?? "remote:\(link.url.host ?? link.url.absoluteString):\(link.url.port ?? 0)"
        return ServerConnection(
            id: id,
            name: pair.server?.name ?? link.name ?? link.url.host ?? "Remote server",
            baseURL: link.apiURL,
            fingerprint: link.fingerprint,
            deviceId: pair.deviceId,
            expiresAt: pair.expiresAt,
            server: pair.server
        )
    }

    /// `PinningDelegate` cancels the challenge on a mismatch, which URLSession reports as cancelled (or as an untrusted
    /// certificate, depending on the OS).
    static func isPinFailure(_ error: URLError) -> Bool {
        switch error.code {
        case .cancelled, .serverCertificateUntrusted, .serverCertificateHasUnknownRoot, .serverCertificateHasBadDate,
             .serverCertificateNotYetValid:
            return true
        default:
            return false
        }
    }
}

// MARK: - Revoking

extension ServerRevoke {
    /// `DELETE <baseURL>/lan/me` with `token`, over a session that pins the connection's certificate fingerprint.
    static func revoke(_ c: ServerConnection, token: String?, session: URLSession? = nil) async -> RevokeOutcome {
        let session = session ?? APIClient.makeSession(fingerprint: c.fingerprint, pinned: c.fingerprint != nil, configuration: .ephemeral)
        defer { session.finishTasksAndInvalidate() }
        return await send(to: c.baseURL.appendingPathComponent("lan").appendingPathComponent("me"), token: token, host: c.hostLabel, session: session)
    }
}

// MARK: - The list

/// The connections and which one is active. Persists the list in `defaults` (`serverConnections`, no tokens), the
/// active id (`activeServerId`) and the mode (`macMode`, `MacMode`); tokens go to `vault`.
///
/// In `client` mode This Mac is not in `connections` at all, so nothing can resolve to it: `fallbackId` (where a
/// removed or unknown server falls back to) is the first paired server instead. Until a mode is chosen (a fresh
/// install) it lists This Mac as before; the window shows onboarding instead (`needsOnboarding`).
@Observable
@MainActor
final class ConnectionStore {
    static let listKey = "serverConnections"
    static let activeKey = "activeServerId"

    /// This Mac first (not in client mode), then paired servers in the order they were added.
    var connections: [ServerConnection] { includesThisMac ? [ServerConnection.thisMac] + remotes : remotes }
    /// Paired servers, in the order they were added.
    private(set) var remotes: [ServerConnection]
    private(set) var activeId: String
    /// Nil until onboarding (or an older install's migration, `MacMode.initial`) decides.
    private(set) var mode: MacMode?

    @ObservationIgnored private let defaults: UserDefaults
    @ObservationIgnored private let vault: TokenVault

    init(defaults: UserDefaults = .standard, vault: TokenVault = KeychainVault(),
         launchAgentInstalled: () -> Bool = MacMode.launchAgentInstalled) {
        self.defaults = defaults
        self.vault = vault
        mode = MacMode.initial(defaults: defaults, launchAgentInstalled: launchAgentInstalled)
        let saved = defaults.data(forKey: Self.listKey).flatMap { try? JSONDecoder().decode([ServerConnection].self, from: $0) } ?? []
        remotes = saved.filter { $0.isRemote }
        let wanted = defaults.string(forKey: Self.activeKey) ?? ServerConnection.localId
        activeId = ServerConnection.localId
        activeId = fallbackId
        // A remote connection whose token is gone (Keychain cleared) can't be used: start on the fallback instead.
        if connection(wanted) != nil, wanted == ServerConnection.localId || vault.token(for: wanted) != nil {
            activeId = wanted
        }
    }

    /// This Mac is a server here: local mode, or no mode chosen yet.
    var includesThisMac: Bool { mode != .client }
    /// The window shows onboarding instead of a server: no mode chosen yet, or client mode with no paired server left.
    var needsOnboarding: Bool { mode == nil || (mode == .client && remotes.isEmpty) }
    /// Where an unknown or removed server falls back to: This Mac, or in client mode the first paired server.
    var fallbackId: String { includesThisMac ? ServerConnection.localId : remotes.first?.id ?? ServerConnection.localId }

    var active: ServerConnection { connection(activeId) ?? connection(fallbackId) ?? ServerConnection.thisMac }

    func connection(_ id: String) -> ServerConnection? { connections.first { $0.id == id } }

    /// A client for `c`: its base URL, its token from the vault, and a session (pinned for a remote server).
    func api(for c: ServerConnection) -> APIClient {
        APIClient(baseURL: c.baseURL, token: c.isRemote ? vault.token(for: c.id) : nil, fingerprint: c.fingerprint, isRemote: c.isRemote)
    }

    /// Adds a paired server, or replaces the one with the same id (pairing it again), and keeps its token.
    /// False when the token couldn't be stored: the connection is not added then.
    @discardableResult
    func add(_ c: ServerConnection, token: String) -> Bool {
        guard c.isRemote, vault.setToken(token, for: c.id) else { return false }
        var c = c
        c.needsRepair = false
        if let i = remotes.firstIndex(where: { $0.id == c.id }) { remotes[i] = c } else { remotes.append(c) }
        save()
        return true
    }

    /// Re-pairs the paired server `id` in place (`ServerConnection.repaired(from:)`) and swaps its token. The caller
    /// has checked `fresh` is the same server (`RepairMatch`). False when `id` isn't paired or the token couldn't be
    /// stored: nothing changes then.
    @discardableResult
    func repair(_ id: String, with fresh: ServerConnection, token: String) -> Bool {
        guard let i = remotes.firstIndex(where: { $0.id == id }), vault.setToken(token, for: id) else { return false }
        remotes[i] = remotes[i].repaired(from: fresh)
        save()
        return true
    }

    /// Removing `id` leaves client mode with no server: the window goes back to onboarding. The remove confirmation says so.
    func removingLeavesNoServer(_ id: String) -> Bool {
        mode == .client && remotes.count == 1 && remotes.first?.id == id
    }

    /// Asks the server of paired connection `id` to revoke this Mac's own token. Doesn't forget anything: the caller
    /// forgets (`remove`) once `tokenIsDead`, or when the user chose "Forget anyway".
    func revoke(_ id: String, session: URLSession? = nil) async -> RevokeOutcome {
        guard id != ServerConnection.localId, let c = remotes.first(where: { $0.id == id }) else { return .alreadyGone }
        return await ServerRevoke.revoke(c, token: vault.token(for: id), session: session)
    }

    /// Forgets a paired server and its token. This Mac can't be removed; removing the active one activates the fallback.
    func remove(_ id: String) {
        guard id != ServerConnection.localId else { return }
        remotes.removeAll { $0.id == id }
        vault.removeToken(for: id)
        if activeId == id { activeId = fallbackId }
        save()
    }

    func activate(_ id: String) {
        guard connection(id) != nil else { return }
        activeId = id
        save()
    }

    /// Switches the mode (onboarding, Settings). Client mode drops This Mac: an active This Mac moves to the first
    /// paired server. Callers move the windows (`StoreRegistry.setMode`).
    func setMode(_ new: MacMode) {
        mode = new
        defaults.set(new.rawValue, forKey: MacMode.key)
        if connection(activeId) == nil { activeId = fallbackId }
        save()
    }

    func setNeedsRepair(_ id: String, _ value: Bool = true) {
        guard let i = remotes.firstIndex(where: { $0.id == id }), remotes[i].needsRepair != value else { return }
        remotes[i].needsRepair = value
        save()
    }

    private func save() {
        defaults.set(try? JSONEncoder().encode(remotes), forKey: Self.listKey)
        defaults.set(activeId, forKey: Self.activeKey)
    }
}

// MARK: - Remote-aware UI

extension AppStore {
    /// This store's server (`serverId`), the fallback (This Mac, or in client mode the first paired server) when it was
    /// removed meanwhile.
    var server: ServerConnection { connections.connection(serverId) ?? connections.active }
    /// This store's server runs on another machine. Views read this (never the URL) to hide what only works next to the
    /// server: Finder and editor actions, files read from disk, the file panel, "Open in Browser", the LAN toggle.
    var isRemote: Bool { server.isRemote }
    /// This store's server name, for "on <name>" in remote-only copy and the window title.
    var serverName: String { server.name }

    /// What re-pairing a server came to (`repair(_:replacing:)`).
    enum RepairOutcome {
        case done
        case failed(String)
        /// The code was for another server: nothing was replaced. `adopt` adds it as a server of its own instead.
        case otherServer(ServerConnection, token: String, warning: String)
    }

    /// Re-pairs the paired server `id` with a new code: redeems `link`, and when the pairing answers for the same server
    /// (`RepairMatch`) swaps the URL, certificate, token and expiry into the existing connection (its id, name and the
    /// windows on it stay), then reconnects. A code for another server replaces nothing (`.otherServer`).
    func repair(_ link: ServerPairLink, replacing id: String) async -> RepairOutcome {
        if demo { return .failed("Pairing isn't available in demo mode") }
        guard let target = connections.connection(id), target.isRemote else { return .failed("That server isn't paired with this Mac.") }
        do {
            let (fresh, token) = try await ServerPairing.redeem(link)
            let match = RepairMatch.check(expectedId: target.id, pairedId: fresh.id, pairedName: fresh.name)
            if let warning = match.warning(replacing: target.name) { return .otherServer(fresh, token: token, warning: warning) }
            guard connections.repair(id, with: fresh, token: token) else { return .failed("Couldn't save the token in the Keychain") }
            // One store per server: this one is the server's, so every window on it picks up the new token.
            if serverId == id { switchServer(to: id, force: true) } else { registry?.store(for: id).switchServer(to: id, force: true) }
            toast = "Re-paired \(target.name)"
            return .done
        } catch {
            return .failed(error.localizedDescription)
        }
    }

    /// Keeps a pairing a re-pair turned out to be for another server, as a server of its own, and moves this window
    /// there (as `pair` does). Returns the error to show, nil on success.
    func adopt(_ c: ServerConnection, token: String) -> String? {
        guard connections.add(c, token: token) else { return "Couldn't save the token in the Keychain" }
        if let registry {
            registry.paired(c.id, from: self)
        } else {
            switchServer(to: c.id, force: true)
            toast = "Connected to \(c.name)"
        }
        return nil
    }
}
