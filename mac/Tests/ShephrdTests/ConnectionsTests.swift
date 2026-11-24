import Foundation
import XCTest
@testable import Shephrd

/// Server connections (`Store/Connections.swift`): the `shephrd://pair` link, the pairing answer, the persisted list and
/// the client each connection gets.
final class ConnectionsTests: XCTestCase {
    private let fp = String(repeating: "ab", count: 32)

    // MARK: Pair link

    func testParsesFullLink() throws {
        let link = try XCTUnwrap(ServerPairLink(URL(string: "shephrd://pair?url=https%3A%2F%2F100.64.1.2%3A4849&code=ABCDEFGHJK&fp=\(fp.uppercased())&name=my%20box")!))
        XCTAssertEqual(link.url.absoluteString, "https://100.64.1.2:4849")
        XCTAssertEqual(link.code, "ABCDEFGHJK")
        XCTAssertEqual(link.fingerprint, fp)
        XCTAssertEqual(link.name, "my box")
        XCTAssertEqual(link.apiURL.absoluteString, "https://100.64.1.2:4849/api")
        XCTAssertEqual(link.pairURL.absoluteString, "https://100.64.1.2:4849/lan/pair")
    }

    func testRefusesHttpsWithoutFingerprint() {
        XCTAssertNil(ServerPairLink(URL(string: "shephrd://pair?url=https://10.0.0.2:4849&code=ABC")!))
    }

    func testAcceptsPlainHttpWithoutFingerprint() throws {
        let link = try XCTUnwrap(ServerPairLink(URL(string: "shephrd://pair?url=http://10.0.0.2:4849&code=ABC")!))
        XCTAssertNil(link.fingerprint)
        XCTAssertNil(link.name)
    }

    func testRefusesPhoneSchemeAndOtherHosts() {
        XCTAssertNil(ServerPairLink(URL(string: "shephrd-mobile://pair?url=http://10.0.0.2:4849&code=ABC")!))
        XCTAssertNil(ServerPairLink(URL(string: "shephrd://workspace/abc")!))
        XCTAssertNil(ServerPairLink(URL(string: "shephrd://pair?url=http://10.0.0.2:4849")!))
        XCTAssertNil(ServerPairLink(URL(string: "shephrd://pair?url=file:///etc/passwd&code=ABC")!))
    }

    func testPastedTextIsTrimmed() {
        XCTAssertNotNil(ServerPairLink(text: "  \"shephrd://pair?url=http://10.0.0.2:4849&code=ABC\"\n"))
        XCTAssertNil(ServerPairLink(text: "hello"))
    }

    // MARK: Pairing answer

    private func link() -> ServerPairLink {
        ServerPairLink(url: URL(string: "https://100.64.1.2:4849")!, code: "C", fingerprint: fp, name: "link name")
    }

    private func info() -> ServerInfo {
        ServerInfo(id: "uuid-1", name: "vps", hostname: "vps-host", os: "linux", version: "0.1.0", herdrVersion: "0.9.5")
    }

    func testConnectionFromFullPair() throws {
        let pair = LanPairResponse(token: "dev.secret", deviceId: "dev", expiresAt: 123, scope: LanScope.full, server: info())
        let c = try ServerPairing.connection(from: pair, link: link())
        XCTAssertEqual(c.id, "uuid-1")
        XCTAssertEqual(c.name, "vps")
        XCTAssertEqual(c.baseURL.absoluteString, "https://100.64.1.2:4849/api")
        XCTAssertEqual(c.fingerprint, fp)
        XCTAssertEqual(c.deviceId, "dev")
        XCTAssertTrue(c.isRemote)
        XCTAssertEqual(c.hostLabel, "100.64.1.2:4849")
    }

    func testRefusesPhoneScope() {
        for scope in [LanScope.phone, nil] {
            let pair = LanPairResponse(token: "t", deviceId: "d", expiresAt: 1, scope: scope, server: info())
            XCTAssertThrowsError(try ServerPairing.connection(from: pair, link: link())) { error in
                XCTAssertEqual(error as? ServerPairing.Failure, .phoneLink)
            }
        }
    }

    func testServerWithoutInfoFallsBackToLink() throws {
        let pair = LanPairResponse(token: "t", deviceId: "d", expiresAt: 1, scope: LanScope.full, server: nil)
        let c = try ServerPairing.connection(from: pair, link: link())
        XCTAssertEqual(c.name, "link name")
        XCTAssertEqual(c.id, "remote:100.64.1.2:4849")
    }

    // MARK: Store

    private func defaults() -> UserDefaults {
        let name = "shephrd.tests.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return d
    }

    private func remote(_ id: String = "uuid-1") -> ServerConnection {
        ServerConnection(id: id, name: "vps", baseURL: URL(string: "https://100.64.1.2:4849/api")!, fingerprint: fp, deviceId: "d", expiresAt: nil)
    }

    @MainActor
    func testOnlyThisMacByDefault() {
        let store = ConnectionStore(defaults: defaults(), vault: MemoryVault())
        XCTAssertEqual(store.connections.map(\.id), [ServerConnection.localId])
        XCTAssertEqual(store.activeId, ServerConnection.localId)
        let api = store.api(for: store.active)
        XCTAssertEqual(api.baseURL, APIClient.defaultBaseURL)
        XCTAssertNil(api.token)
        XCTAssertFalse(api.isRemote)
    }

    @MainActor
    func testAddActivatePersistAndRemove() {
        let d = defaults()
        let vault = MemoryVault()
        let store = ConnectionStore(defaults: d, vault: vault)
        XCTAssertTrue(store.add(remote(), token: "dev.secret"))
        store.activate("uuid-1")
        XCTAssertEqual(store.active.id, "uuid-1")

        // Reloaded: same list and active server; the token lives only in the vault, never in UserDefaults.
        let again = ConnectionStore(defaults: d, vault: vault)
        XCTAssertEqual(again.connections.map(\.id), [ServerConnection.localId, "uuid-1"])
        XCTAssertEqual(again.activeId, "uuid-1")
        let saved = String(data: d.data(forKey: ConnectionStore.listKey) ?? Data(), encoding: .utf8) ?? ""
        XCTAssertFalse(saved.contains("dev.secret"))
        let api = again.api(for: again.active)
        XCTAssertEqual(api.token, "dev.secret")
        XCTAssertTrue(api.isRemote)
        XCTAssertEqual(api.fingerprint, fp)

        again.remove("uuid-1")
        XCTAssertEqual(again.activeId, ServerConnection.localId)
        XCTAssertNil(vault.token(for: "uuid-1"))
        XCTAssertEqual(ConnectionStore(defaults: d, vault: vault).connections.count, 1)
    }

    @MainActor
    func testRePairingReplacesAndClearsNeedsRepair() {
        let store = ConnectionStore(defaults: defaults(), vault: MemoryVault())
        store.add(remote(), token: "old")
        store.setNeedsRepair("uuid-1")
        XCTAssertTrue(store.connection("uuid-1")!.needsRepair)
        var renamed = remote()
        renamed.name = "renamed"
        store.add(renamed, token: "new")
        XCTAssertEqual(store.remotes.count, 1)
        XCTAssertEqual(store.connection("uuid-1")?.name, "renamed")
        XCTAssertFalse(store.connection("uuid-1")!.needsRepair)
        XCTAssertEqual(store.api(for: store.connection("uuid-1")!).token, "new")
    }

    @MainActor
    func testThisMacCannotBeRemoved() {
        let store = ConnectionStore(defaults: defaults(), vault: MemoryVault())
        store.remove(ServerConnection.localId)
        XCTAssertEqual(store.connections.count, 1)
    }

    @MainActor
    func testActiveWithoutTokenFallsBackToThisMac() {
        let d = defaults()
        let vault = MemoryVault()
        let store = ConnectionStore(defaults: d, vault: vault)
        store.add(remote(), token: "t")
        store.activate("uuid-1")
        vault.removeToken(for: "uuid-1")
        XCTAssertEqual(ConnectionStore(defaults: d, vault: vault).activeId, ServerConnection.localId)
    }

    // MARK: Client

    func testRemoteRequestCarriesBearerAndNoOrigin() {
        let api = APIClient(baseURL: URL(string: "https://100.64.1.2:4849/api")!, token: "dev.secret", fingerprint: fp, isRemote: true)
        let get = api.request("GET", "state")
        XCTAssertEqual(get.url?.absoluteString, "https://100.64.1.2:4849/api/state")
        XCTAssertEqual(get.value(forHTTPHeaderField: "Authorization"), "Bearer dev.secret")
        XCTAssertNil(get.value(forHTTPHeaderField: "Origin"))
        XCTAssertNil(get.value(forHTTPHeaderField: "X-Shephrd"))
        let post = api.request("POST", "agents/p/prompt", body: ["text": "hi"])
        XCTAssertEqual(post.value(forHTTPHeaderField: "X-Shephrd"), "1")
        XCTAssertEqual(post.value(forHTTPHeaderField: "Authorization"), "Bearer dev.secret")
    }

    func testLocalRequestHasNoToken() {
        let req = APIClient().request("POST", "agents/p/focus")
        XCTAssertNil(req.value(forHTTPHeaderField: "Authorization"))
        XCTAssertEqual(req.value(forHTTPHeaderField: "X-Shephrd"), "1")
    }

    func testSameOrigin() {
        let api = APIClient(baseURL: URL(string: "https://100.64.1.2:4849/api")!, token: "t", fingerprint: fp, isRemote: true)
        XCTAssertTrue(api.isSameOrigin(URL(string: "https://100.64.1.2:4849/api/media?path=/x.png")!))
        XCTAssertFalse(api.isSameOrigin(URL(string: "https://github.com/x.png")!))
        XCTAssertFalse(api.isSameOrigin(URL(string: "http://100.64.1.2:4849/api/media")!))
        XCTAssertFalse(api.isSameOrigin(URL(string: "https://100.64.1.2:4850/api/media")!))
    }

    // MARK: Live (opt-in)

    /// Against a real LAN listener: `SHEPHRD_TEST_PAIR_LINK=<full-scope shephrd://pair link> swift test --filter Live`.
    /// Redeems it over the pinned session, reads `/state` and the first SSE event with the token, then checks that a
    /// wrong fingerprint is refused before anything is sent. Skipped without the variable.
    func testLivePairing() async throws {
        guard let raw = ProcessInfo.processInfo.environment["SHEPHRD_TEST_PAIR_LINK"] else { throw XCTSkip("no SHEPHRD_TEST_PAIR_LINK") }
        let link = try XCTUnwrap(ServerPairLink(text: raw))

        var wrong = link
        wrong.fingerprint = String(repeating: "00", count: 32)
        do {
            _ = try await ServerPairing.redeem(wrong, deviceName: "shephrd test (wrong pin)")
            XCTFail("a wrong fingerprint was accepted")
        } catch {
            XCTAssertEqual(error as? ServerPairing.Failure, .certificateMismatch)
        }

        let (c, token) = try await ServerPairing.redeem(link, deviceName: "shephrd test")
        let api = APIClient(baseURL: c.baseURL, token: token, fingerprint: c.fingerprint, isRemote: true)
        let state = try await api.state()
        XCTAssertNotNil(state.updatedAt)
        let server = try await api.send(ServerInfo.self, "GET", "server")
        XCTAssertEqual(server.id, c.id)
        // A write (X-Shephrd + bearer): opening a phone pairing code, which a full-scope device may do.
        let status = try await api.send(LanStatus.self, "POST", "lan/pairing", body: LanPairingRequest(scope: LanScope.phone))
        XCTAssertEqual(status.pairing?.scope, LanScope.phone)

        // SSE: the first event on connect is the whole state.
        let got = expectation(description: "first SSE event")
        let stream = EventStream(api: api)
        let fulfilled = Box()
        await MainActor.run {
            stream.start(onPayload: { data in
                if !fulfilled.value, DecodeDiagnostics.eventType(data) == "state" { fulfilled.value = true; got.fulfill() }
            }, onStatus: { _ in })
        }
        await fulfillment(of: [got], timeout: 10)
        stream.stop()

        // A wrong token: 401, and the client reports it.
        let refused = expectation(description: "401 reported")
        var bad = APIClient(baseURL: c.baseURL, token: "nope.nope", fingerprint: c.fingerprint, isRemote: true)
        bad.onUnauthorized = { refused.fulfill() }
        _ = try? await bad.state()
        await fulfillment(of: [refused], timeout: 5)
    }
}

private final class Box: @unchecked Sendable { var value = false }
