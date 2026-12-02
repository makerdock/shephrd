import Foundation

/// Whether the window may show the app, or the server still needs setting up (`Views/Setup/SetupView.swift`).
enum SetupGate: Equatable {
    /// Not answered yet.
    case checking
    /// GitHub or a harness is missing on the server.
    case blocked
    case open
}

/// The server setup gate: the app stays hidden until the server's machine has GitHub and a harness, both signed in.
/// Once open it stays open while the app runs (an expired token mid-work must not hide a running fleet), and after a
/// server is blocked, only Continue opens it, so the optional tools can still be set up.
extension AppStore {
    private static let readyKey = "setupReadyServers"

    /// This server was ready the last time: show the app while checking again, instead of a flash of "Checking…".
    var setupKnownReady: Bool { prefs.stringArray(forKey: Self.readyKey)?.contains(serverId) == true }

    /// What the window shows. Offline, the app's own banner explains it.
    var setupScreen: SetupGate {
        guard setupGate == .checking else { return setupGate }
        if case .offline = connection { return .open }
        return setupKnownReady ? .open : .checking
    }

    /// On every (re)connect. A server that can't say (older, or failing) doesn't lock anyone out.
    func loadSetup() async {
        guard !demo else { return }
        let generation = serverGeneration
        for attempt in 0..<3 {
            do {
                let s = try await api.setupStatus()
                guard serverGeneration == generation else { return }
                apply(setup: s)
                return
            } catch {
                guard serverGeneration == generation, !Task.isCancelled else { return }
                note(route: "setup", error)
                if case APIClient.APIError.http(404, _) = error { break }
                if attempt < 2 { try? await Task.sleep(for: .seconds(2)) }
                guard serverGeneration == generation else { return }
            }
        }
        if setupGate == .checking { setupGate = .open }
    }

    func apply(setup s: SetupStatus) {
        setup = s
        // The server was updated to one that can say: ask it as if connecting for the first time.
        if missingRoutes.remove("setup") != nil, setupGate == .open { setupGate = .checking }
        if setupGate == .checking { setupGate = s.ready ? .open : .blocked }
        var ids = Set(prefs.stringArray(forKey: Self.readyKey) ?? [])
        let changed = s.ready ? ids.insert(serverId).inserted : ids.remove(serverId) != nil
        if changed { prefs.set(ids.sorted(), forKey: Self.readyKey) }
    }

    /// Continue, once the server is ready.
    func finishSetup() {
        guard setup?.ready == true else { return }
        showPalette = false
        setupGate = .open
    }
}
