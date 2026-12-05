import XCTest
@testable import Shephrd

/// Per-window servers (`StoreRegistry`): one store per server shared by the windows on it, a switch moves only its
/// window, a store nobody shows is let go after the grace period, and app-wide events (notification clicks, links from
/// outside, removing a server) reach the right server. Nothing connects (`connects: false`).
@MainActor
final class StoreRegistryTests: XCTestCase {
    private let box = ServerConnection(id: "box-1", name: "shephrd-core", baseURL: URL(string: "https://100.64.1.2:4849/api")!,
                                       fingerprint: "ab", deviceId: "d", expiresAt: nil)

    private let box2 = ServerConnection(id: "box-2", name: "spare", baseURL: URL(string: "https://100.64.1.3:4849/api")!,
                                        fingerprint: "cd", deviceId: "e", expiresAt: nil)

    /// A registry in `mode` (local unless asked) with the box paired. The mode is set here, never inferred from this
    /// Mac: `MacMode.initial` reads the real `~/Library/LaunchAgents/dev.shephrd.server.plist`, so without it a Mac with
    /// no local server (a cloud Mac, a fresh install) has no mode, shows onboarding, and drops every outside link.
    private func registry(grace: Duration = .milliseconds(30), mode: MacMode = .local, extra: [ServerConnection] = []) -> StoreRegistry {
        let name = "shephrd.tests.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        let connections = ConnectionStore(defaults: d, vault: MemoryVault(), launchAgentInstalled: { false })
        XCTAssertNil(connections.mode, "a fresh install: nothing decided until the test says so")
        for c in [box] + extra { XCTAssertTrue(connections.add(c, token: "t")) }
        connections.setMode(mode)
        XCTAssertFalse(connections.needsOnboarding)
        return StoreRegistry(demo: false, connections: connections, prefs: d, grace: grace, connects: false)
    }

    func testTwoWindowsOnOneServerShareOneStore() {
        let r = registry()
        let a = UUID(), b = UUID()
        r.register(a, server: ServerConnection.localId)
        r.register(b, server: ServerConnection.localId)
        XCTAssertTrue(r.store(for: ServerConnection.localId) === r.store(for: ServerConnection.localId))
        XCTAssertEqual(r.liveServers, [ServerConnection.localId], "one store, so one event stream")
        XCTAssertEqual(r.startedServers, [ServerConnection.localId])
    }

    func testSwitchingMovesOnlyThatWindow() {
        let r = registry()
        let a = UUID(), b = UUID()
        r.register(a, server: ServerConnection.localId)
        r.register(b, server: ServerConnection.localId)
        r.move(b, to: box.id)
        XCTAssertEqual(r.windowServers[a], ServerConnection.localId)
        XCTAssertEqual(r.windowServers[b], box.id)
        XCTAssertFalse(r.store(for: ServerConnection.localId) === r.store(for: box.id))
        XCTAssertTrue(r.store(for: box.id).isRemote)
        XCTAssertFalse(r.store(for: ServerConnection.localId).isRemote)
        XCTAssertEqual(Set(r.startedServers), [ServerConnection.localId, box.id], "both live at once")
    }

    func testAStoreNobodyShowsStopsAfterTheGrace() async {
        let r = registry()
        let a = UUID()
        r.register(a, server: ServerConnection.localId)
        r.move(a, to: box.id)
        XCTAssertEqual(Set(r.startedServers), [ServerConnection.localId, box.id], "kept through the switch")
        try? await Task.sleep(for: .milliseconds(150))
        XCTAssertEqual(r.startedServers, [box.id], "This Mac's store let go once no window showed it")
        XCTAssertEqual(r.liveServers, [box.id])
    }

    func testComingBackWithinTheGraceKeepsTheStore() async {
        let r = registry(grace: .milliseconds(200))
        let a = UUID()
        r.register(a, server: ServerConnection.localId)
        let first = r.store(for: ServerConnection.localId)
        r.move(a, to: box.id)
        r.move(a, to: ServerConnection.localId)
        try? await Task.sleep(for: .milliseconds(300))
        XCTAssertTrue(r.store(for: ServerConnection.localId) === first, "no reconnect for a quick round trip")
    }

    func testAnUnknownSavedServerOpensOnThisMac() {
        let r = registry()
        let a = UUID()
        r.register(a, server: "gone")
        XCTAssertEqual(r.windowServers[a], ServerConnection.localId)
        XCTAssertEqual(r.store(for: "gone").serverId, ServerConnection.localId)
    }

    func testTheKeyWindowSetsWhereNewWindowsAndSettingsGo() {
        let r = registry()
        let a = UUID(), b = UUID()
        r.register(a, server: ServerConnection.localId)
        r.register(b, server: box.id)
        r.becameKey(b)
        XCTAssertEqual(r.lastServer, box.id)
        XCTAssertEqual(r.connections.activeId, box.id, "remembered for the next launch")
        r.becameKey(a)
        XCTAssertEqual(r.lastServer, ServerConnection.localId)
    }

    func testANotificationFromAServerWithNoWindowOpensOne() {
        let r = registry()
        var opened: [WindowRequest] = []
        r.requestWindow = { opened.append($0) }
        r.register(UUID(), server: ServerConnection.localId)
        r.route(Links.attention(cardId: "c1", workspaceId: "w1"), server: box.id)
        XCTAssertEqual(opened.map(\.serverId), [box.id], "a window on the box opens")
        XCTAssertTrue(r.startedServers.contains(box.id))
        XCTAssertEqual(r.store(for: box.id).pendingURL, Links.attention(cardId: "c1", workspaceId: "w1"),
                       "the box's store holds the click until its first state")
        XCTAssertNil(r.store(for: ServerConnection.localId).pendingURL, "nothing lands on This Mac")
    }

    func testAnOutsideLinkNamingAServerGoesThere() {
        let r = registry()
        var opened: [WindowRequest] = []
        r.requestWindow = { opened.append($0) }
        let a = UUID()
        r.register(a, server: ServerConnection.localId)
        let url = URL(string: "shephrd://workspace/w1?server=box-1")!
        r.openExternal(url, arrivedAt: a)
        XCTAssertEqual(opened.map(\.serverId), [box.id])
        XCTAssertEqual(r.store(for: box.id).pendingURL, url)
        // Without `server=` it stays with the window it arrived at.
        let plain = URL(string: "shephrd://workspace/w2")!
        r.openExternal(plain, arrivedAt: a)
        XCTAssertEqual(r.store(for: ServerConnection.localId).pendingURL, plain)
        XCTAssertEqual(opened.count, 1)
    }

    func testAnOutsideLinkNamingAServerGoesThereInClientMode() {
        let r = registry(mode: .client, extra: [box2])
        var opened: [WindowRequest] = []
        r.requestWindow = { opened.append($0) }
        let a = UUID()
        r.register(a, server: box.id)
        let url = URL(string: "shephrd://workspace/w1?server=box-2")!
        r.openExternal(url, arrivedAt: a)
        XCTAssertEqual(opened.map(\.serverId), [box2.id], "a window on the other paired server opens")
        XCTAssertEqual(r.store(for: box2.id).pendingURL, url)
        XCTAssertNil(r.store(for: box.id).pendingURL)
        // A link naming the server the window already shows stays in that window.
        let same = URL(string: "shephrd://workspace/w2?server=box-1")!
        r.openExternal(same, arrivedAt: a)
        XCTAssertEqual(r.store(for: box.id).pendingURL, same)
        // This Mac isn't a server in client mode: a link naming it stays where it arrived, nothing reaches localhost.
        let local = URL(string: "shephrd://workspace/w3?server=local")!
        r.openExternal(local, arrivedAt: a)
        XCTAssertEqual(r.store(for: box.id).pendingURL, local)
        XCTAssertEqual(opened.count, 1)
        XCTAssertFalse(r.liveServers.contains(ServerConnection.localId))
    }

    func testAnOutsideLinkDuringOnboardingWaitsForNoServer() {
        let name = "shephrd.tests.\(UUID().uuidString)"
        let d = UserDefaults(suiteName: name)!
        d.removePersistentDomain(forName: name)
        let r = StoreRegistry(demo: false, connections: ConnectionStore(defaults: d, vault: MemoryVault(), launchAgentInstalled: { false }),
                              prefs: d, connects: false)
        XCTAssertTrue(r.needsOnboarding)
        var opened: [WindowRequest] = []
        r.requestWindow = { opened.append($0) }
        r.openExternal(URL(string: "shephrd://workspace/w1?server=box-1")!, arrivedAt: UUID())
        XCTAssertTrue(opened.isEmpty, "no mode chosen: no server to open, onboarding stays")
        XCTAssertTrue(r.liveServers.isEmpty)
    }

    func testRemovingAServerMovesItsWindowsToThisMac() {
        let r = registry()
        let a = UUID(), b = UUID()
        r.register(a, server: box.id)
        r.register(b, server: ServerConnection.localId)
        r.becameKey(a)
        r.removeServer(box.id)
        XCTAssertEqual(r.windowServers[a], ServerConnection.localId)
        XCTAssertEqual(r.windowServers[b], ServerConnection.localId)
        XCTAssertNil(r.connections.connection(box.id))
        XCTAssertEqual(r.startedServers, [ServerConnection.localId])
        XCTAssertEqual(r.lastServer, ServerConnection.localId)
    }

    func testNewWindowOpensOnTheKeyWindowsServer() {
        let r = registry()
        let a = UUID(), b = UUID()
        r.register(a, server: ServerConnection.localId)
        r.register(b, server: box.id)
        r.becameKey(a)
        XCTAssertEqual(ShephrdCommands.newWindowRequest(from: r.windowServers[b], registry: r).serverId, box.id,
                       "⌘N in the box's window opens on the box, though This Mac's window was used last")
        XCTAssertEqual(ShephrdCommands.newWindowRequest(from: nil, registry: r).serverId, ServerConnection.localId,
                       "no key window: the server used last")
        XCTAssertNotEqual(ShephrdCommands.newWindowRequest(from: box.id, registry: r),
                          ShephrdCommands.newWindowRequest(from: box.id, registry: r), "a new window each time, not the same one refocused")
    }

    func testNotificationIdsKeepServersApart() {
        XCTAssertEqual(MacNotifications.requestId(cardId: "pr:1", serverId: ServerConnection.localId), "pr:1", "This Mac as before")
        XCTAssertEqual(MacNotifications.requestId(cardId: "pr:1", serverId: "box-1"), "box-1|pr:1")
    }

    func testDemoHasOneStore() {
        let r = StoreRegistry(demo: true, connects: false)
        r.register(UUID(), server: "box-1")
        XCTAssertEqual(r.liveServers, [ServerConnection.localId])
        XCTAssertTrue(r.store(for: "anything") === r.store(for: ServerConnection.localId))
    }
}
