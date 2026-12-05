import XCTest
@testable import Shephrd

/// Client-only mode (`MacMode`): the migration that keeps existing installs local, a connection list without This Mac,
/// where windows fall back to, and when onboarding shows. Nothing connects (`connects: false`).
@MainActor
final class MacModeTests: XCTestCase {
    private let box = ServerConnection(id: "box-1", name: "shephrd-core", baseURL: URL(string: "https://100.64.1.2:4849/api")!,
                                       fingerprint: "ab", deviceId: "d", expiresAt: nil)
    private let box2 = ServerConnection(id: "box-2", name: "spare", baseURL: URL(string: "https://100.64.1.3:4849/api")!,
                                        fingerprint: "cd", deviceId: "e", expiresAt: nil)

    private func defaults() -> UserDefaults {
        let name = "shephrd.tests.mode.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        return d
    }

    private func store(_ d: UserDefaults, agent: Bool = false, vault: TokenVault = MemoryVault()) -> ConnectionStore {
        ConnectionStore(defaults: d, vault: vault, launchAgentInstalled: { agent })
    }

    // MARK: Migration

    func testFreshInstallAsks() {
        let d = defaults()
        XCTAssertNil(MacMode.initial(defaults: d, launchAgentInstalled: { false }))
        XCTAssertNil(d.string(forKey: MacMode.key), "nothing saved until onboarding answers")
        XCTAssertTrue(store(d).needsOnboarding)
    }

    func testAnInstallThatRanBeforeStaysLocalWithoutAsking() {
        for key in MacMode.legacyKeys {
            let d = defaults()
            d.set("x", forKey: key)
            XCTAssertEqual(MacMode.initial(defaults: d, launchAgentInstalled: { false }), .local, key)
            XCTAssertEqual(d.string(forKey: MacMode.key), "local", "decided once: \(key)")
        }
    }

    func testAnInstalledLocalServerStaysLocal() {
        let d = defaults()
        XCTAssertEqual(MacMode.initial(defaults: d, launchAgentInstalled: { true }), .local)
        XCTAssertFalse(store(d, agent: true).needsOnboarding)
    }

    func testASavedChoiceWins() {
        let d = defaults()
        d.set("client", forKey: MacMode.key)
        d.set("local", forKey: ConnectionStore.activeKey)
        XCTAssertEqual(MacMode.initial(defaults: d, launchAgentInstalled: { true }), .client)
    }

    // MARK: Connections

    func testClientModeHasNoThisMac() {
        let d = defaults()
        let c = store(d)
        XCTAssertTrue(c.add(box, token: "t"))
        c.setMode(.client)
        XCTAssertEqual(c.connections.map(\.id), [box.id])
        XCTAssertNil(c.connection(ServerConnection.localId))
        XCTAssertEqual(c.fallbackId, box.id)
        XCTAssertEqual(c.activeId, box.id, "an active This Mac moved to the paired server")
        XCTAssertFalse(c.needsOnboarding)

        // Relaunch: the same, from what was saved.
        let again = store(d)
        XCTAssertEqual(again.mode, .client)
        XCTAssertEqual(again.connections.map(\.id), [box.id])
        XCTAssertEqual(again.activeId, box.id)
    }

    func testLocalModeKeepsThisMacFirst() {
        let c = store(defaults())
        XCTAssertTrue(c.add(box, token: "t"))
        c.setMode(.local)
        XCTAssertEqual(c.connections.map(\.id), [ServerConnection.localId, box.id])
        XCTAssertEqual(c.fallbackId, ServerConnection.localId)
    }

    func testRemovingTheLastServerInClientModeShowsOnboarding() {
        let c = store(defaults())
        XCTAssertTrue(c.add(box, token: "t"))
        XCTAssertTrue(c.add(box2, token: "t2"))
        c.setMode(.client)
        c.activate(box.id)
        c.remove(box.id)
        XCTAssertEqual(c.activeId, box2.id, "falls back to the next paired server, never This Mac")
        XCTAssertFalse(c.needsOnboarding)
        c.remove(box2.id)
        XCTAssertTrue(c.needsOnboarding)
        XCTAssertTrue(c.connections.isEmpty)
    }

    func testAMissingTokenInClientModeStartsOnAnotherServer() {
        let d = defaults()
        let vault = MemoryVault()
        let c = store(d, vault: vault)
        XCTAssertTrue(c.add(box, token: "t"))
        XCTAssertTrue(c.add(box2, token: "t2"))
        c.setMode(.client)
        c.activate(box2.id)
        vault.removeToken(for: box2.id)
        XCTAssertEqual(store(d, vault: vault).activeId, box.id)
    }

    // MARK: Registry

    private func registry(_ c: ConnectionStore, d: UserDefaults) -> StoreRegistry {
        StoreRegistry(demo: false, connections: c, prefs: d, grace: .milliseconds(30), connects: false)
    }

    func testSwitchingToClientMovesThisMacsWindowsAndDropsItsStore() {
        let d = defaults()
        let c = store(d)
        XCTAssertTrue(c.add(box, token: "t"))
        c.setMode(.local)
        let r = registry(c, d: d)
        let a = UUID(), b = UUID()
        r.register(a, server: ServerConnection.localId)
        r.register(b, server: box.id)
        r.becameKey(a)
        r.setMode(.client)
        XCTAssertEqual(r.windowServers[a], box.id)
        XCTAssertEqual(r.windowServers[b], box.id)
        XCTAssertEqual(r.startedServers, [box.id], "This Mac's store stopped at once")
        XCTAssertEqual(r.liveServers, [box.id])
        XCTAssertEqual(r.lastServer, box.id)
        XCTAssertEqual(r.resolve(ServerConnection.localId), box.id, "a saved This Mac window opens on the server")
        XCTAssertFalse(r.needsOnboarding)
    }

    func testClientModeWithoutAServerNeedsOnboardingAndStartsNothing() {
        let d = defaults()
        let c = store(d)
        c.setMode(.client)
        let r = registry(c, d: d)
        XCTAssertTrue(r.needsOnboarding)
        XCTAssertTrue(r.startedServers.isEmpty)
    }

    func testAPairLinkDuringOnboardingWaitsForTheScreen() {
        let d = defaults()
        let r = registry(store(d), d: d)
        XCTAssertTrue(r.needsOnboarding)
        r.openExternal(URL(string: "shephrd://pair?url=http://10.0.0.2:4859&code=ABC")!, arrivedAt: UUID())
        XCTAssertEqual(r.pendingPairLink?.code, "ABC")
        XCTAssertTrue(r.liveServers.isEmpty, "no store made for the link")
    }

    func testAPairLinkAfterTheLastServerIsRemovedWaitsForTheScreen() {
        let d = defaults()
        let c = store(d)
        XCTAssertTrue(c.add(box, token: "t"))
        c.setMode(.client)
        let r = registry(c, d: d)
        r.register(UUID(), server: box.id)
        r.removeServer(box.id)
        XCTAssertTrue(r.needsOnboarding, "client mode, nothing paired: onboarding again")
        r.openExternal(URL(string: "shephrd://pair?url=https://10.0.0.2:4849&code=XYZ&fp=AB:CD")!, arrivedAt: UUID())
        XCTAssertEqual(r.pendingPairLink?.code, "XYZ")
        XCTAssertEqual(r.pendingPairLink?.fingerprint, "abcd")
        XCTAssertFalse(r.liveServers.contains(ServerConnection.localId), "nothing reaches localhost")
    }

    func testOtherLinksDuringOnboardingKeepAWaitingPairLink() {
        let d = defaults()
        let r = registry(store(d), d: d)
        r.openExternal(URL(string: "shephrd://pair?url=http://10.0.0.2:4859&code=ABC")!, arrivedAt: UUID())
        // A non-pairing link (no server to show it on yet) and an unusable pairing link (https without a pin) are
        // ignored; neither clears the link onboarding is about to redeem.
        r.openExternal(URL(string: "shephrd://workspace/w1?server=box-1")!, arrivedAt: UUID())
        r.openExternal(URL(string: "shephrd://pair?url=https://10.0.0.3:4849&code=NOPIN")!, arrivedAt: UUID())
        XCTAssertEqual(r.pendingPairLink?.code, "ABC")
        XCTAssertTrue(r.liveServers.isEmpty)
    }

    func testRunLocallyLeavesOnboarding() {
        let d = defaults()
        let r = registry(store(d), d: d)
        r.runLocally()
        XCTAssertFalse(r.needsOnboarding)
        XCTAssertEqual(r.connections.mode, .local)
        XCTAssertEqual(r.lastServer, ServerConnection.localId)
    }

    func testRemovingTheLastServerInClientModeMovesNoWindowToThisMac() {
        let d = defaults()
        let c = store(d)
        XCTAssertTrue(c.add(box, token: "t"))
        c.setMode(.client)
        let r = registry(c, d: d)
        let a = UUID()
        r.register(a, server: box.id)
        r.removeServer(box.id)
        XCTAssertNotEqual(r.windowServers[a], ServerConnection.localId)
        XCTAssertFalse(r.startedServers.contains(ServerConnection.localId))
        XCTAssertTrue(r.needsOnboarding)
    }

    // MARK: Settings copy

    func testSettingsCopyNamesWhereWindowsGo() {
        XCTAssertTrue(MacModeSettings.confirmMessage(.client, remotes: ["shephrd-core"]).contains("move to shephrd-core"))
        XCTAssertTrue(MacModeSettings.confirmMessage(.client, remotes: []).contains("connect to one"))
        XCTAssertTrue(MacModeSettings.confirmMessage(.local, remotes: []).contains("install-launchd"))
    }

    func testOnboardingLinkRoundTrips() throws {
        let fp = String(repeating: "ab", count: 32)
        let link = ServerPairLink(url: URL(string: "https://100.121.84.20:4859")!, code: "ABCDEFGHJK", fingerprint: fp, name: "my box")
        XCTAssertEqual(ServerPairLink(text: MacModeView.text(link)), link)
    }
}
