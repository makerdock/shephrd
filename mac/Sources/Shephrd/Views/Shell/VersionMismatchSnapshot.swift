import AppKit
import SwiftUI

/// `--render-mismatch <dir>`: the version-mismatch overlay off screen (the whole `RootView`) in each state, and the same
/// card in Settings → Setup and → Updates, under a dark and a light system appearance. Fixtures only, then exits.
@MainActor
enum VersionMismatchSnapshot {
    private static func target(_ state: String, apply: Bool = false, blocked: String? = nil) -> UpdateTarget {
        UpdateTarget(commit: "3582107a31c0", state: state, changes: [], behind: 3, canApply: apply, blocked: blocked)
    }

    private static func status(_ server: UpdateTarget, app: UpdateTarget? = nil, running: UpdateStatus.Running? = nil) -> UpdateStatus {
        UpdateStatus(server: server, app: app, latest: nil, checkedAt: nil, running: running, build: nil, error: nil)
    }

    static func renderAndExit(to dir: String) -> Never {
        AppUpdate.replaceableForRenders = true
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        for dark in [true, false] {
            let end = dark ? "dark" : "light"
            let old: (AppStore) -> Void = { $0.missingRoutes = ["setup", "update"] }
            let behind: (AppStore) -> Void = {
                $0.missingRoutes = ["setup"]
                $0.serverUpdate = status(target("available", apply: true))
            }
            func overlay(_ name: String, remote: Bool = true, _ edit: @escaping (AppStore) -> Void) {
                draw(out.appending(path: "\(name)-\(end).png"), size: NSSize(width: 1180, height: 720), dark: dark, remote: remote, edit) { RootView() }
            }
            overlay("1-server-behind", behind)
            overlay("2-app-behind") { $0.serverApi = ApiCompat(level: 2, minApp: 2); $0.serverUpdate = status(target("current")) }
            overlay("3-updating") { behind($0); $0.serverUpdating = true; $0.serverUpdate?.running = .init(target: "server", step: "Installing dependencies") }
            overlay("4-failed") { behind($0); $0.serverUpdateProblem = "Couldn't move to main: fatal: unable to access github.com" }
            overlay("5-no-update-route", old)
            overlay("6-no-update-route-this-mac", remote: false, old)
            let page = NSSize(width: 600, height: 480)
            draw(out.appending(path: "7-settings-setup-\(end).png"), size: page, dark: dark, remote: true, old) {
                SetupGroups().padding(20).frame(maxHeight: .infinity, alignment: .top)
            }
            draw(out.appending(path: "8-settings-updates-\(end).png"), size: page, dark: dark, remote: true, old) {
                UpdatesSettingsView().frame(maxHeight: .infinity, alignment: .top)
            }
        }
        exit(0)
    }

    private static func draw<V: View>(_ file: URL, size: NSSize, dark: Bool, remote: Bool, _ edit: (AppStore) -> Void, @ViewBuilder _ view: () -> V) {
        let suite = "dev.shephrd.render-mismatch"
        let defaults = UserDefaults(suiteName: suite)!
        defaults.removePersistentDomain(forName: suite)
        defer { defaults.removePersistentDomain(forName: suite) }
        let connections = ConnectionStore(defaults: defaults, vault: MemoryVault())
        let box = ServerConnection(id: "fixture-remote", name: "build-box", baseURL: URL(string: "https://build-box.tail1234.ts.net:4849/api")!,
                                   server: ServerInfo(id: "fixture-remote", name: "build-box", hostname: "build-box", os: "linux", version: "0.1.0"))
        _ = connections.add(box, token: "fixture")
        let store = AppStore(demo: false, connections: connections, prefs: defaults, serverId: remote ? box.id : ServerConnection.localId)
        store.connection = .online
        store.state = FleetState(herdrConnected: true)
        store.setupGate = .open
        AppUpdate.shared.status = nil
        edit(store)
        // As the app does: it is dark under either system appearance (`preferredColorScheme`).
        let host = NSHostingView(rootView: view()
            .environment(store)
            .environment(LayoutPrefs(defaults: defaults))
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark)
            .frame(width: size.width, height: size.height)
            .background(Theme.surface))
        NSApp?.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: dark ? .darkAqua : .aqua)
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
        try? png.write(to: file)
        print(file.path)
    }
}
