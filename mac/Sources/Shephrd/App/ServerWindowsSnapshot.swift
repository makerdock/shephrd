import AppKit
import SwiftUI

/// `--render-server-windows <dir> --remote <api url> [--remote-name <name>]`: three real `ServerWindow`s off screen
/// (borderless windows that are never shown), on one `StoreRegistry`: window 1 and window 3 on This Mac
/// (`SHEPHRD_URL`, set it to a throwaway server), window 2 on the remote one. Both servers are live at once, and windows 1
/// and 3 share one store (one event stream). Then window 3's switcher moves it to the remote server, leaving window 1 on
/// This Mac. Writes, each with the window title drawn in a strip above it (the real title bar is hidden):
/// - `window-1-this-mac.png`, `window-2-remote.png`: the two windows on their servers.
/// - `side-by-side.png`: windows 1 and 2 next to each other.
/// - `after-switch.png`: window 1 (still This Mac) next to window 3 after its switch to the remote server.
/// Prints the registry's stores and which window is on which server. Scratch defaults and an in-memory token vault:
/// the app's saved servers and Keychain are never read or written.
@MainActor
enum ServerWindowsSnapshot {
    static let size = NSSize(width: 1180, height: 760)
    static let strip: CGFloat = 34

    static func renderAndExit(to dir: String, remote: String, remoteName: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let suite = "dev.shephrd.render.server-windows"
        UserDefaults().removePersistentDomain(forName: suite)
        guard let defaults = UserDefaults(suiteName: suite), let remoteURL = URL(string: remote) else {
            print("render-server-windows: bad --remote \(remote)"); exit(1)
        }
        let connections = ConnectionStore(defaults: defaults, vault: MemoryVault())
        let box = ServerConnection(id: "render-remote", name: remoteName, baseURL: remoteURL, fingerprint: nil,
                                   deviceId: "render", expiresAt: nil)
        guard connections.add(box, token: "render-token") else { print("render-server-windows: couldn't add the remote"); exit(1) }
        let registry = StoreRegistry(demo: false, connections: connections, prefs: defaults, grace: .seconds(1))

        let w1 = Hosted(registry: registry, request: WindowRequest(serverId: ServerConnection.localId), defaults: defaults)
        let w2 = Hosted(registry: registry, request: WindowRequest(serverId: box.id), defaults: defaults)
        let w3 = Hosted(registry: registry, request: WindowRequest(serverId: ServerConnection.localId), defaults: defaults)
        func settle(_ seconds: Double) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }

        let deadline = Date().addingTimeInterval(15)
        while Date() < deadline, registry.store(for: ServerConnection.localId).state == nil || registry.store(for: box.id).state == nil {
            settle(0.1)
        }
        settle(1.0)
        report(registry, [("window 1", w1), ("window 2", w2), ("window 3", w3)])
        print("windows 1 and 3 share one store: \(w1.store === w3.store); window 2's store differs: \(w2.store !== w1.store)")

        var ok = registry.store(for: ServerConnection.localId).state != nil && registry.store(for: box.id).state != nil
        let i1 = w1.image(), i2 = w2.image()
        ok = write(i1, out.appendingPathComponent("window-1-this-mac.png")) && ok
        ok = write(i2, out.appendingPathComponent("window-2-remote.png")) && ok
        ok = write(sideBySide(i1, i2), out.appendingPathComponent("side-by-side.png")) && ok

        // Idle: with both servers connected and nothing arriving, no window's body runs again (#186: a layout loop
        // pegged a core while idle). Counted over 5 s with three windows open, including the forced relayouts.
        RenderProbe.reset()
        RenderProbe.enabled = true
        let cpuBefore = cpuSeconds()
        settle(5)
        for w in [w1, w2, w3] { w.window.contentView?.layoutSubtreeIfNeeded() }
        let cpu = cpuSeconds() - cpuBefore
        RenderProbe.enabled = false
        let idle = RenderProbe.counts.filter { $0.value > 0 }
        print("idle 5 s, three windows on two servers: body runs \(idle.isEmpty ? "none" : idle.description) · CPU \(String(format: "%.2f", cpu)) s (\(String(format: "%.1f", cpu / 5 * 100))%)")
        ok = idle.isEmpty && cpu / 5 < 0.05 && ok

        // Window 3's switcher: only window 3 moves.
        if let id = w3.windowId { registry.move(id, to: box.id) }
        settle(1.5)
        print("after window 3 switched:")
        report(registry, [("window 1", w1), ("window 2", w2), ("window 3", w3)])
        ok = write(sideBySide(w1.image(), w3.image()), out.appendingPathComponent("after-switch.png")) && ok

        for w in [w1, w2, w3] { w.close() }
        settle(1.5)
        print("all closed; stores still started: \(registry.startedServers)")
        UserDefaults().removePersistentDomain(forName: suite)
        exit(ok ? 0 : 1)
    }

    /// This process's user + system CPU time, in seconds.
    private static func cpuSeconds() -> Double {
        var u = rusage()
        getrusage(RUSAGE_SELF, &u)
        return Double(u.ru_utime.tv_sec + u.ru_stime.tv_sec) + Double(u.ru_utime.tv_usec + u.ru_stime.tv_usec) / 1_000_000
    }

    private static func report(_ registry: StoreRegistry, _ windows: [(String, Hosted)]) {
        for (name, w) in windows {
            let s = w.store
            print("  \(name): \(s?.serverName ?? "-") (\(s?.server.hostLabel ?? "-")) · \(s?.state?.workspaces.count ?? 0) workspaces · title \"\(w.title)\"")
        }
        print("  stores: \(registry.liveServers) · started: \(registry.startedServers)")
    }

    /// One `ServerWindow` in a never-shown borderless window, as the app's `WindowGroup` would host it.
    @MainActor
    final class Hosted {
        let window: NSWindow
        let registry: StoreRegistry
        /// The window's id in the registry: the entry its `onAppear` added.
        private(set) var windowId: UUID?

        init(registry: StoreRegistry, request: WindowRequest, defaults: UserDefaults) {
            self.registry = registry
            let before = Set(registry.windowServers.keys)
            let view = ServerWindow(request: request)
                .environment(registry)
                .defaultAppStorage(defaults)
                .environment(\.renderingSnapshot, true)
                .environment(\.colorScheme, .dark)
                .frame(width: size.width, height: size.height)
            let host = NSHostingView(rootView: view)
            host.appearance = NSAppearance(named: .darkAqua)
            host.frame = NSRect(origin: .zero, size: size)
            window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.appearance = NSAppearance(named: .darkAqua)
            window.contentView = host
            host.layoutSubtreeIfNeeded()
            RunLoop.main.run(until: Date().addingTimeInterval(0.2))
            windowId = Set(registry.windowServers.keys).subtracting(before).first
        }

        var store: AppStore? { windowId.flatMap { registry.windowServers[$0] }.map { registry.store(for: $0) } }
        /// What `ServerWindow`'s `navigationTitle` says (a borderless window has no title bar to show it).
        var title: String { "Shephrd — \(store?.serverName ?? "?")" }

        func image() -> NSImage {
            let host = window.contentView!
            host.layoutSubtreeIfNeeded()
            let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds)!
            host.cacheDisplay(in: host.bounds, to: rep)
            let shot = NSImage(size: host.bounds.size)
            shot.addRepresentation(rep)
            return titled(shot, title)
        }

        func close() {
            window.contentView = nil
            window.close()
        }
    }

    /// A title strip above the window: its title, centred, as a hidden title bar would name it in the Window menu.
    private static func titled(_ shot: NSImage, _ title: String) -> NSImage {
        let s = NSSize(width: shot.size.width, height: shot.size.height + strip)
        let img = NSImage(size: s)
        img.lockFocus()
        NSColor(white: 0.16, alpha: 1).setFill()
        NSRect(origin: .zero, size: s).fill()
        shot.draw(in: NSRect(origin: .zero, size: shot.size))
        let attrs: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: 13, weight: .semibold), .foregroundColor: NSColor(white: 0.88, alpha: 1)]
        let t = NSAttributedString(string: title, attributes: attrs)
        let ts = t.size()
        t.draw(at: NSPoint(x: (s.width - ts.width) / 2, y: shot.size.height + (strip - ts.height) / 2))
        for (i, c) in [NSColor(red: 1, green: 0.37, blue: 0.34, alpha: 1), NSColor(red: 1, green: 0.74, blue: 0.18, alpha: 1),
                       NSColor(red: 0.16, green: 0.78, blue: 0.25, alpha: 1)].enumerated() {
            c.setFill()
            NSBezierPath(ovalIn: NSRect(x: 14 + CGFloat(i) * 20, y: shot.size.height + (strip - 12) / 2, width: 12, height: 12)).fill()
        }
        img.unlockFocus()
        return img
    }

    private static func sideBySide(_ a: NSImage, _ b: NSImage) -> NSImage {
        let gap: CGFloat = 24
        let s = NSSize(width: a.size.width + b.size.width + gap * 3, height: max(a.size.height, b.size.height) + gap * 2)
        let img = NSImage(size: s)
        img.lockFocus()
        NSColor(white: 0.08, alpha: 1).setFill()
        NSRect(origin: .zero, size: s).fill()
        a.draw(in: NSRect(x: gap, y: gap, width: a.size.width, height: a.size.height))
        b.draw(in: NSRect(x: gap * 2 + a.size.width, y: gap, width: b.size.width, height: b.size.height))
        img.unlockFocus()
        return img
    }

    private static func write(_ image: NSImage, _ file: URL) -> Bool {
        guard let tiff = image.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { return false }
        do { try png.write(to: file) } catch { return false }
        print("\(file.path)  \(Int(image.size.width))×\(Int(image.size.height)) pt")
        return true
    }
}
