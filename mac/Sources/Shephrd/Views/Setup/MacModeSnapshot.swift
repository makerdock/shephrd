import AppKit
import SwiftUI

/// `--render-mac-mode <dir>`: onboarding's "How should this Mac run Shephrd?" (`MacModeView`) and Settings → General's
/// mode row (`MacModeSettings`) off screen, in each state, from fixtures, then exits. Scratch defaults and an in-memory
/// token vault; nothing connects and nothing is paired (Pair is inert in a render).
@MainActor
enum MacModeSnapshot {
    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let fp = "3f9a0c4e8b1d2a7f6e5c4b3a29180f7e6d5c4b3a2918f0e7d6c5b4a392817f6e"
        let link = "shephrd://pair?url=https%3A%2F%2Fexample-host.tail1234.ts.net%3A4859&code=K7QM2XR9TB&fp=\(fp)&name=example-host"
        var ok = true

        let (fresh, _) = registry(mode: nil)
        ok = draw(MacModeView(), fresh, out.appendingPathComponent("0-welcome.png")) && ok
        ok = draw(MacModeView(welcome: false), fresh, out.appendingPathComponent("1-onboarding.png")) && ok
        ok = draw(MacModeView(choice: .connect, link: link), fresh, out.appendingPathComponent("2-connect-link.png")) && ok
        ok = draw(MacModeView(choice: .connect, byHand: true, address: "https://example-host.tail1234.ts.net:4859", code: "K7QM2-XR9TB"), fresh,
                  out.appendingPathComponent("3-connect-by-hand.png")) && ok
        ok = draw(MacModeView(choice: .connect, link: link,
                              error: ServerPairing.Failure.certificateMismatch.errorDescription), fresh,
                  out.appendingPathComponent("4-connect-error.png")) && ok
        ok = draw(MacModeView(choice: .local), fresh, out.appendingPathComponent("5-run-locally.png")) && ok
        ok = draw(MacModeView(choice: .local, serverInstalled: true), fresh, out.appendingPathComponent("5b-run-locally-server-found.png")) && ok

        let (client, _) = registry(mode: .client)
        ok = draw(settings, client, out.appendingPathComponent("6-settings-client.png"), size: NSSize(width: 640, height: 240)) && ok
        let (local, _) = registry(mode: .local)
        ok = draw(settings, local, out.appendingPathComponent("7-settings-local.png"), size: NSSize(width: 640, height: 240)) && ok
        print("client mode: connections \(client.connections.connections.map(\.id)), needsOnboarding \(client.needsOnboarding), resolve(local) → \(client.resolve(ServerConnection.localId))")
        print("local mode: connections \(local.connections.connections.map(\.id))")
        print("fresh install: needsOnboarding \(fresh.needsOnboarding)")
        exit(ok ? 0 : 1)
    }

    private static var settings: some View {
        SettingsPage { MacModeSettings() }.environment(\.renderingSnapshot, true).background(Theme.canvas)
    }

    private static func registry(mode: MacMode?) -> (StoreRegistry, UserDefaults) {
        let suite = "dev.shephrd.render.mac-mode.\(mode?.rawValue ?? "fresh")"
        UserDefaults().removePersistentDomain(forName: suite)
        let defaults = UserDefaults(suiteName: suite)!
        let connections = ConnectionStore(defaults: defaults, vault: MemoryVault(), launchAgentInstalled: { false })
        if let mode {
            let box = ServerConnection(id: "render-box", name: "example-host", baseURL: URL(string: "https://example-host.tail1234.ts.net:4859/api")!,
                                       fingerprint: "ab", deviceId: "render", expiresAt: nil)
            _ = connections.add(box, token: "render")
            connections.setMode(mode)
        }
        return (StoreRegistry(demo: false, connections: connections, prefs: defaults, connects: false), defaults)
    }

    private static func draw(_ view: some View, _ registry: StoreRegistry, _ file: URL, size: NSSize = NSSize(width: 1280, height: 800)) -> Bool {
        let root = view
            .environment(registry)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, RenderAppearance.scheme)
            .frame(width: size.width, height: size.height)
            .background(Theme.surface)
        let host = NSHostingView(rootView: root)
        host.appearance = RenderAppearance.ns
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = RenderAppearance.ns
        window.contentView = host
        defer { window.contentView = nil; window.close() }
        host.layoutSubtreeIfNeeded()
        RunLoop.main.run(until: Date().addingTimeInterval(0.4))
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { return false }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]), (try? png.write(to: file)) != nil else { return false }
        print(file.path)
        return true
    }
}
