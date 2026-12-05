import AppKit
import Observation
import SwiftUI

/// What a Shephrd window is opened for (`WindowGroup(for: WindowRequest.self)`): the server it shows. `nonce` keeps two
/// requests for the same server apart, so ⌘N on a window opens a second window on that server instead of bringing the
/// first one forward (SwiftUI reuses a window already presenting an equal value).
struct WindowRequest: Codable, Hashable, Sendable {
    var serverId: String
    var nonce = UUID()
}

/// One `AppStore` per server, shared by every window on it, so two windows on one server hold one state and one event
/// stream. Each window registers the server it shows (`register`), and a store nobody shows any more is stopped after
/// `grace` (a window switching servers, or closing and reopening, doesn't drop the connection on the way).
///
/// Anything app-wide goes through here so it lands on the right server: a notification click (`route`) focuses the
/// window used last on the server that posted it, or opens one there; a `shephrd://` link from outside (`openExternal`)
/// goes to the server named by its `server=` query, else to the window it arrived at; pairing and removing a server move
/// the windows involved; Settings shows the server of the window used last (`lastServer`).
@Observable
@MainActor
final class StoreRegistry {
    /// How long a store with no window keeps its connection.
    nonisolated static let grace: Duration = .seconds(10)

    let demo: Bool
    let connections: ConnectionStore
    /// The server each window shows, by window id. Windows read their own entry; a move is a write here.
    private(set) var windowServers: [UUID: String] = [:]
    /// The server of the window used last (key last): where Settings points and where a window with no saved server opens.
    private(set) var lastServer: String

    @ObservationIgnored private var stores: [String: AppStore] = [:]
    @ObservationIgnored private var started: Set<String> = []
    @ObservationIgnored private var stopping: [String: Task<Void, Never>] = [:]
    @ObservationIgnored private var nsWindows: [UUID: WeakWindow] = [:]
    /// Window ids, the one key most recently last.
    @ObservationIgnored private var keyOrder: [UUID] = []
    @ObservationIgnored private let prefs: UserDefaults
    @ObservationIgnored private let grace: Duration
    /// false in unit tests: stores are made and tracked but never connect (nothing reaches a server).
    @ObservationIgnored private let connects: Bool
    /// Opens a new window (set from a window's `openWindow` environment action; the registry has no scene of its own).
    @ObservationIgnored var requestWindow: ((WindowRequest) -> Void)?

    init(demo: Bool, connections: ConnectionStore? = nil, prefs: UserDefaults = .standard, grace: Duration = StoreRegistry.grace,
         connects: Bool = true) {
        self.demo = demo
        self.connects = connects
        self.prefs = prefs
        self.grace = grace
        // Demo mode never talks to a server, so it doesn't read the saved connections (or the Keychain).
        let connections = connections ?? (demo ? ConnectionStore(defaults: UserDefaults(suiteName: "dev.shephrd.demo") ?? .standard,
                                                                 vault: MemoryVault()) : ConnectionStore())
        self.connections = connections
        lastServer = demo ? ServerConnection.localId : connections.activeId
    }

    /// `id` if it is a known server, else the fallback: This Mac, or in client mode the first paired server (a saved
    /// window whose server was removed meanwhile, or This Mac's windows after switching to client mode). Demo has one.
    func resolve(_ id: String?) -> String {
        if demo { return ServerConnection.localId }
        if let id, connections.connection(id) != nil { return id }
        return connections.fallbackId
    }

    // MARK: - Mode (`MacMode`)

    /// Windows show onboarding (`MacModeView`) instead of a server: a fresh install, or client mode with no paired
    /// server. Never in demo.
    var needsOnboarding: Bool { !demo && connections.needsOnboarding }

    /// A `shephrd://pair` link that arrived while onboarding was up: the onboarding screen picks it up and pairs.
    var pendingPairLink: ServerPairLink?

    /// Switches the mode. Client mode: every window on This Mac moves to the first paired server (or to onboarding when
    /// there is none) and This Mac's store stops now, so nothing talks to localhost any more. Local mode adds This Mac
    /// back to the switcher; no window moves.
    func setMode(_ mode: MacMode) {
        guard !demo else { return }
        connections.setMode(mode)
        guard mode == .client else { return }
        let local = ServerConnection.localId
        let fallback = connections.fallbackId
        if fallback != local {
            for w in windowServers.filter({ $0.value == local }).map(\.key) { move(w, to: fallback) }
        }
        stopping[local]?.cancel()
        stopping[local] = nil
        if connects { stores[local]?.stop() }
        stores[local] = nil
        started.remove(local)
        if lastServer == local { setLast(connections.fallbackId) }
    }

    /// Onboarding's "Connect to a server": redeems the full-scope link, keeps the server, and switches to client mode
    /// on it. The windows (all on onboarding) then open on it. Returns the error to show, nil on success.
    func connectAsClient(_ link: ServerPairLink) async -> String? {
        guard !demo else { return "Pairing isn't available in demo mode" }
        do {
            let (c, token) = try await ServerPairing.redeem(link)
            guard connections.add(c, token: token) else { return "Couldn't save the token in the Keychain" }
            connections.activate(c.id)
            setMode(.client)
            setLast(c.id)
            store(for: c.id).toast = "Connected to \(c.name)"
            return nil
        } catch {
            return error.localizedDescription
        }
    }

    /// Onboarding's "Run locally on this Mac" (or Settings → General): today's app, on This Mac.
    func runLocally() {
        guard !demo else { return }
        setMode(.local)
        setLast(ServerConnection.localId)
    }

    /// The store for `id`, made on first use (not started: `register` or `route` starts it, outside a view update).
    func store(for id: String) -> AppStore {
        let id = resolve(id)
        if let s = stores[id] { return s }
        let s = AppStore(demo: demo, connections: connections, prefs: prefs, serverId: id)
        s.registry = self
        stores[id] = s
        return s
    }

    /// The stores alive now, by server id (tests and the off-screen render).
    var liveServers: [String] { stores.keys.sorted() }
    /// The servers whose store is started (connected), by id.
    var startedServers: [String] { started.sorted() }

    /// The store is connected (or loading fixtures). Idempotent.
    private func ensureStarted(_ id: String) {
        stopping[id]?.cancel()
        stopping[id] = nil
        guard !started.contains(id) else { return }
        started.insert(id)
        let s = store(for: id)
        if connects { s.start() }
    }

    // MARK: - Windows

    /// A window shows `server` (it appeared, or switched). Starts that store and lets the old one go if nobody else shows it.
    func register(_ window: UUID, server: String) {
        let id = resolve(server)
        let old = windowServers[window]
        if old != id { windowServers[window] = id }
        ensureStarted(id)
        if let old, old != id { stopIfUnused(old) }
        if keyOrder.last == window { setLast(id) }
    }

    /// The window closed.
    func unregister(_ window: UUID) {
        guard let old = windowServers.removeValue(forKey: window) else { return }
        nsWindows[window] = nil
        keyOrder.removeAll { $0 == window }
        stopIfUnused(old)
    }

    /// The window's switcher picked `server`: only that window moves.
    func move(_ window: UUID, to server: String) { register(window, server: server) }

    /// The `NSWindow` behind a window id, for focusing it (`WindowReader`).
    func attach(_ window: UUID, _ ns: NSWindow) {
        nsWindows[window] = WeakWindow(window: ns)
    }

    /// The window became key: Settings and the next window without a saved server follow its server.
    func becameKey(_ window: UUID) {
        keyOrder.removeAll { $0 == window }
        keyOrder.append(window)
        if let id = windowServers[window] { setLast(id) }
    }

    private func setLast(_ id: String) {
        if lastServer != id { lastServer = id }
        if !demo, connections.activeId != id { connections.activate(id) }
    }

    /// Windows showing `server` that have an `NSWindow`, the one used most recently first.
    func windows(on server: String) -> [UUID] {
        let on = windowServers.filter { $0.value == server && nsWindows[$0.key]?.window != nil }.map(\.key)
        let recent = keyOrder.reversed().filter { on.contains($0) }
        return recent + on.filter { !recent.contains($0) }.sorted { $0.uuidString < $1.uuidString }
    }

    private func stopIfUnused(_ id: String) {
        guard !demo, !windowServers.values.contains(id), started.contains(id) else { return }
        stopping[id]?.cancel()
        let grace = grace
        stopping[id] = Task { [weak self] in
            try? await Task.sleep(for: grace)
            guard !Task.isCancelled, let self, !self.windowServers.values.contains(id) else { return }
            if self.connects { self.stores[id]?.stop() }
            self.stores[id] = nil
            self.started.remove(id)
            self.stopping[id] = nil
        }
    }

    // MARK: - Routing

    /// Opens `url` on `server`: focuses the window used last there, or opens a new window on it. Notification clicks.
    func route(_ url: URL, server: String) {
        let id = resolve(server)
        ensureStarted(id)
        if let w = windows(on: id).first, let ns = nsWindows[w]?.window {
            ns.makeKeyAndOrderFront(nil)
            becameKey(w)
        } else {
            requestWindow?(WindowRequest(serverId: id))
        }
        // The store queues the link until its first state when it is still connecting.
        store(for: id).open(url)
    }

    /// A `shephrd://` link from outside, delivered to `window`. `server=<id>` in the query sends it to that server's
    /// window; a pairing link stays with the window it arrived at (pairing moves that window to the new server).
    func openExternal(_ url: URL, arrivedAt window: UUID) {
        // Onboarding is up: there is no server to hand the link to. A pairing link waits for the onboarding screen.
        if needsOnboarding {
            if url.host?.lowercased() == "pair", let link = ServerPairLink(url) { pendingPairLink = link }
            return
        }
        let here = windowServers[window] ?? lastServer
        if url.host?.lowercased() != "pair",
           let target = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "server" })?.value,
           resolve(target) != here {
            route(url, server: target)
            return
        }
        store(for: here).open(url)
    }

    // MARK: - Pairing and removing

    /// `from` (a window's store) just paired `id`. A store already on `id` reconnects with the new token, and the window
    /// used last on `from`'s server (the one whose sheet or link did it) moves to `id`.
    func paired(_ id: String, from: AppStore) {
        if let s = stores[id] { s.switchServer(to: id, force: true) }
        if let w = windows(on: from.serverId).first ?? windowServers.first(where: { $0.value == from.serverId })?.key {
            move(w, to: id)
        }
        store(for: id).toast = "Connected to \(connections.connection(id)?.name ?? "the server")"
    }

    /// Forgets a paired server: every window on it moves to the fallback (This Mac, or in client mode the next paired
    /// server; with none left, the windows show onboarding) and its store stops now.
    func removeServer(_ id: String) {
        guard id != ServerConnection.localId else { return }
        let moving = windowServers.filter { $0.value == id }.map(\.key)
        connections.remove(id)
        let fallback = connections.fallbackId
        if connections.connection(fallback) != nil {
            for w in moving { move(w, to: fallback) }
        }
        stopping[id]?.cancel()
        stopping[id] = nil
        if connects { stores[id]?.stop() }
        stores[id] = nil
        started.remove(id)
        if lastServer == id { setLast(connections.fallbackId) }
    }
}

/// A window reference that doesn't keep the window alive.
struct WeakWindow {
    weak var window: NSWindow?
}

/// Reports the hosting `NSWindow` once it exists and every time it becomes key. A zero-size background view.
struct WindowReader: NSViewRepresentable {
    var attached: (NSWindow) -> Void
    var becameKey: () -> Void

    func makeNSView(context: Context) -> NSView {
        let v = ReaderView()
        v.attached = attached
        v.becameKey = becameKey
        return v
    }

    func updateNSView(_ nsView: NSView, context: Context) {}

    final class ReaderView: NSView {
        var attached: ((NSWindow) -> Void)?
        var becameKey: (() -> Void)?
        private var observer: NSObjectProtocol?

        override func viewDidMoveToWindow() {
            super.viewDidMoveToWindow()
            if let observer { NotificationCenter.default.removeObserver(observer) }
            observer = nil
            guard let window else { return }
            attached?(window)
            if window.isKeyWindow { becameKey?() }
            observer = NotificationCenter.default.addObserver(forName: NSWindow.didBecomeKeyNotification, object: window, queue: .main) { [weak self] _ in
                MainActor.assumeIsolated { self?.becameKey?() }
            }
        }

        deinit {
            if let observer { NotificationCenter.default.removeObserver(observer) }
        }
    }
}

// MARK: - The window's server, in the environment

/// What a window's server switcher can do to its own window: move it to another server, or open a server in a new
/// window. Views off a window (harnesses) get nil and fall back to the store's own `switchServer`.
struct WindowServerActions {
    var serverId: String
    var switchTo: (String) -> Void
    var openInNewWindow: (String) -> Void
}

private struct WindowServerActionsKey: EnvironmentKey {
    static let defaultValue: WindowServerActions? = nil
}

extension EnvironmentValues {
    var windowServer: WindowServerActions? {
        get { self[WindowServerActionsKey.self] }
        set { self[WindowServerActionsKey.self] = newValue }
    }
}

/// The key window's store and layout, for the menu commands (`ShephrdCommands`).
struct FocusedStoreKey: FocusedValueKey { typealias Value = AppStore }
struct FocusedLayoutKey: FocusedValueKey { typealias Value = LayoutPrefs }
struct FocusedWindowServerKey: FocusedValueKey { typealias Value = WindowServerActions }

extension FocusedValues {
    var appStore: AppStore? {
        get { self[FocusedStoreKey.self] }
        set { self[FocusedStoreKey.self] = newValue }
    }
    var windowLayout: LayoutPrefs? {
        get { self[FocusedLayoutKey.self] }
        set { self[FocusedLayoutKey.self] = newValue }
    }
    var windowServer: WindowServerActions? {
        get { self[FocusedWindowServerKey.self] }
        set { self[FocusedWindowServerKey.self] = newValue }
    }
}
