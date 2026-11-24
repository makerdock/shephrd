import AppKit
import SwiftUI

/// `--render-server-switcher <dir> [--pair <shephrd://pair link>]`: renders the server switcher and the remote-aware
/// sheets off screen to PNGs, then exits. No window, no screen capture.
///
/// It never touches what the real app reads: the connections live in a scratch UserDefaults suite
/// (`dev.shephrd.render-server-switcher`, wiped before and after) and an in-memory token vault, `AppStore` keeps its
/// own preferences (archived Workspaces, last-viewed times) in that suite too (`prefs`), and "This Mac" points at a dead
/// port (`SHEPHRD_URL=http://127.0.0.1:1/api` for this process), so the live server on 4848 is never called.
///
/// With `--pair` (a full-scope link from `shephrd pair --scope full` on the box) it first checks that the same link with a
/// wrong fingerprint is refused (`ServerPairing.Failure.certificateMismatch`, nothing sent), then pairs through the app's
/// own steps (those of `AppStore.pair`: `ServerPairing.redeem` over pinned TLS, `ConnectionStore.add`, `switchServer`), loads the
/// server's `GET /state`, `GET /lan` (after opening a phone code) and `GET /workspaces/known`, renders, and finally revokes
/// its own device (`POST /lan/devices/:id/revoke`) so the box isn't left with a stale Mac. Without `--pair` it renders
/// fixtures (`DemoData` and a made-up remote), so it works offline.
///
/// The switcher's button is drawn by `ServerSwitcherLabel`, the same view the `Menu` uses as its label.
/// - `mac-switcher.png`: the sidebar header, the switcher showing the remote (cloud glyph, name, host:port), and the
///   remote's Workspaces.
/// - `mac-switcher-menu.png`: the switcher's menu rows (This Mac + the remote, ✓ on the active one, Pair a Server…,
///   Remove ▸), drawn from `ServerSwitcher.title`/`glyph` (an `NSMenu` can't be opened off screen).
/// - `mac-phone-access.png`: Settings → Phone on the remote with an open phone code (its QR code holds the
///   `shephrd-mobile://pair` link naming the remote's listener).
/// - `mac-add-workspace.png`: "Reopen or add a Workspace" on the remote (path field, its known list).
@MainActor
enum ServerSwitcherSnapshot {
    static let suite = "dev.shephrd.render-server-switcher"

    static func renderAndExit(to dir: String, pair: String?) -> Never {
        // Before anything reads `APIClient.defaultBaseURL` (ServerConnection.thisMac): This Mac is a dead port here.
        setenv("SHEPHRD_URL", "http://127.0.0.1:1/api", 1)
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        UserDefaults().removePersistentDomain(forName: suite)
        guard let defaults = UserDefaults(suiteName: suite) else { fail("no scratch defaults suite") }
        let connections = ConnectionStore(defaults: defaults, vault: MemoryVault())
        // The same suite for AppStore's own preferences (last-viewed times are written as soon as a state is applied).
        let store = AppStore(demo: false, connections: connections, prefs: defaults)

        var ok = false
        var done = false
        Task { @MainActor in
            if let pair {
                ok = await live(store: store, link: pair, out: out)
            } else {
                ok = fixtures(store: store, out: out)
            }
            done = true
        }
        while !done { RunLoop.main.run(until: Date().addingTimeInterval(0.01)) }
        UserDefaults().removePersistentDomain(forName: suite)
        exit(ok ? 0 : 1)
    }

    // MARK: - Against a real server

    private static func live(store: AppStore, link raw: String, out: URL) async -> Bool {
        guard let link = ServerPairLink(text: raw) else { log("not a shephrd://pair link: \(raw)"); return false }
        log("link: \(link.url.absoluteString) name=\(link.name ?? "-") fp=\(link.fingerprint ?? "-")")

        // A wrong fingerprint must be refused before anything is sent (so the code stays usable for the real pairing).
        if let fp = link.fingerprint {
            var bad = link
            bad.fingerprint = String(fp.dropLast()) + (fp.hasSuffix("0") ? "1" : "0")
            do {
                _ = try await ServerPairing.redeem(bad, deviceName: "render-server-switcher (wrong fp)")
                log("FAIL: a wrong fingerprint was accepted")
                return false
            } catch ServerPairing.Failure.certificateMismatch {
                log("wrong fingerprint: refused (certificateMismatch) — \(ServerPairing.Failure.certificateMismatch.errorDescription ?? "")")
            } catch {
                log("FAIL: a wrong fingerprint failed with \(error) instead of certificateMismatch")
                return false
            }
        }

        // `AppStore.pair` without its toast, and under a fixed device name (the default is this Mac's name, which would
        // end up in the committed screenshots).
        let c: ServerConnection
        do {
            let (paired, token) = try await ServerPairing.redeem(link, deviceName: "Shephrd render harness")
            guard store.connections.add(paired, token: token) else { log("couldn't keep the token"); return false }
            store.switchServer(to: paired.id, force: true)
            c = store.connections.active
        } catch {
            log("pairing failed: \(error.localizedDescription)")
            return false
        }
        log("paired: id=\(c.id) name=\(c.name) host=\(c.hostLabel) device=\(c.deviceId ?? "-") remote=\(c.isRemote) server=\(c.server.map { "\($0.name) \($0.os) v\($0.version) herdr \($0.herdrVersion ?? "-")" } ?? "-")")

        // `switchServer` started `GET /state` and the event stream; wait for the state.
        let deadline = Date().addingTimeInterval(20)
        while store.state == nil && Date() < deadline { try? await Task.sleep(nanoseconds: 100_000_000) }
        guard let state = store.state else { log("no GET /state from \(c.name)"); await revoke(store, c); return false }
        store.connection = .online
        log("state: \(state.workspaces.count) workspace(s): \(state.workspaces.map(\.name).joined(separator: ", "))")

        var ok = true
        do {
            let lan = try await store.api.startLanPairing()
            log("phone code: \(lan.pairing?.scope ?? "-") \(lan.pairing?.link ?? "-")")
            let known = try await store.api.knownWorkspaces()
            log("known: \(known.known.map(\.root).joined(separator: ", ")) (home \(known.home))")
            ok = render(store: store, lan: lan, known: known, out: out)
            _ = try? await store.api.cancelLanPairing()
        } catch {
            log("FAIL: \(error.localizedDescription)")
            ok = false
        }
        await revoke(store, c)
        return ok
    }

    /// Revokes this run's own device with its own full token, then shows the token is dead.
    private static func revoke(_ store: AppStore, _ c: ServerConnection) async {
        guard let id = c.deviceId else { return }
        let api = store.api
        do {
            // Raw: revoking the calling device ends its own connections, so the 200 can come back with an empty body.
            let body = try await api.raw("POST", "lan/devices/\(id)/revoke")
            log("revoked own device \(id): 200 (\(body.count) bytes)")
        } catch {
            log("revoke failed: \(error.localizedDescription)")
        }
        do {
            _ = try await api.raw("GET", "state")
            log("after revoke: GET /state still answered (unexpected)")
        } catch {
            log("after revoke: GET /state refused — \(error.localizedDescription)")
        }
    }

    // MARK: - Fixtures

    private static func fixtures(store: AppStore, out: URL) -> Bool {
        let remote = ServerConnection(
            id: "fixture-remote", name: "shephrd-standin",
            baseURL: URL(string: "https://100.101.102.103:4849/api")!,
            fingerprint: String(repeating: "ab", count: 32), deviceId: "0123456789abcdef",
            expiresAt: (Date().timeIntervalSince1970 + 14 * 86_400) * 1000,
            server: ServerInfo(id: "fixture-remote", name: "shephrd-standin", hostname: "shephrd-standin", os: "linux",
                               version: "0.1.0", herdrVersion: "0.9.5")
        )
        guard store.connections.add(remote, token: "fixture") else { return false }
        store.connections.activate(remote.id)
        DemoData.load(into: store)
        store.connection = .online
        let now = Date().timeIntervalSince1970 * 1000
        let lan = """
        {"enabled":true,"listening":true,"url":"https://100.101.102.103:4849","host":"100.101.102.103","port":4849,"tls":true,
         "fingerprint":"\(remote.fingerprint!)","error":null,
         "pairing":{"code":"7K2MQ9XR4T","expiresAt":\(now + 300_000),"scope":"phone",
           "link":"shephrd-mobile://pair?url=https://100.101.102.103:4849&code=7K2MQ9XR4T&fp=\(remote.fingerprint!)&name=shephrd-standin"},
         "devices":[
           {"id":"0123456789abcdef","name":"MacBook Pro","createdAt":\(now - 3_600_000),"lastSeenAt":\(now - 5_000),"expiresAt":\(now + 13 * 86_400_000),"scope":"full"},
           {"id":"fedcba9876543210","name":"iPhone","createdAt":\(now - 86_400_000),"lastSeenAt":\(now - 600_000),"expiresAt":\(now + 29 * 86_400_000),"scope":"phone"}],
         "allowlist":[],"remote":{"host":"100.101.102.103","hostnames":["shephrd-standin.tailnet.ts.net"]}}
        """
        let known = """
        {"home":"/home/shephrd","known":[
          {"root":"/home/shephrd/code/api","name":"api","lastSeenAt":\(now - 7_200_000)},
          {"root":"/home/shephrd/code/site","name":"site","lastSeenAt":\(now - 172_800_000)}]}
        """
        guard let l = try? JSONDecoder().decode(LanStatus.self, from: Data(lan.utf8)),
              let k = try? JSONDecoder().decode(KnownWorkspaces.self, from: Data(known.utf8)) else { log("fixtures don't decode"); return false }
        return render(store: store, lan: l, known: k, out: out)
    }

    // MARK: - Rendering

    private static func render(store: AppStore, lan: LanStatus, known: KnownWorkspaces, out: URL) -> Bool {
        let workspaces = store.activeWorkspaces
        let header = VStack(alignment: .leading, spacing: 0) {
            HStack {
                Spacer()
                ShephrdMark().fill(Theme.icon).frame(width: 16, height: 16).padding(.trailing, 18)
            }
            .frame(height: 40)
            ServerSwitcherLabel(active: store.connections.active).padding(.horizontal, 10).padding(.bottom, 6)
            SectionLabel(title: "Workspaces", count: workspaces.count).padding(.top, 6)
            VStack(spacing: 2) { ForEach(workspaces) { WorkspaceRow(workspace: $0) } }.padding(.horizontal, 10)
        }
        .padding(.bottom, 12)
        .frame(width: Theme.sidebarWidth)
        .background(Theme.canvas)
        var ok = write(header, width: Theme.sidebarWidth, store: store, to: out.appendingPathComponent("mac-switcher.png"))

        let menu = VStack(alignment: .leading, spacing: 4) {
            ServerSwitcherLabel(active: store.connections.active).padding(.horizontal, 10).frame(width: Theme.sidebarWidth)
            HStack(alignment: .bottom, spacing: -6) {
                SwitcherMenuRows()
                MenuPanel { ForEach(store.connections.remotes) { MenuRow(title: $0.name) } }
                    .padding(.bottom, 4)
            }
            .padding(.leading, 14)
        }
        .padding(.vertical, 10)
        .padding(.trailing, 14)
        .background(Theme.canvas)
        ok = write(menu, width: nil, store: store, to: out.appendingPathComponent("mac-switcher-menu.png")) && ok

        let phone = PhoneAccessView(initial: lan).background(Color(nsColor: .windowBackgroundColor))
        ok = write(phone, width: 520, store: store, to: out.appendingPathComponent("mac-phone-access.png")) && ok

        // `ImageRenderer` draws an AppKit-backed `TextField` as a placeholder, so this one goes through a hosting view.
        let add = AddWorkspaceSheet(initial: known)
        ok = writeHosted(add, width: 520, store: store, to: out.appendingPathComponent("mac-add-workspace.png")) && ok
        return ok
    }

    private static func write<V: View>(_ view: V, width: CGFloat?, store: AppStore, to file: URL) -> Bool {
        let r = ImageRenderer(content: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark))
        r.scale = 2
        r.proposedSize = ProposedViewSize(width: width, height: nil)
        guard let img = r.nsImage, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff),
              let png = rep.representation(using: .png, properties: [:]) else { log("couldn't render \(file.lastPathComponent)"); return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(img.size.width))×\(Int(img.size.height)) pt")
        return true
    }

    /// Draws `view` in an `NSHostingView` inside a borderless window that is never shown (AppKit controls included).
    private static func writeHosted<V: View>(_ view: V, width: CGFloat, store: AppStore, to file: URL) -> Bool {
        let host = NSHostingView(rootView: view
            .environment(store)
            .environment(\.renderingSnapshot, true)
            .environment(\.colorScheme, .dark)
            .frame(width: width))
        host.appearance = NSAppearance(named: .darkAqua)
        let size = NSSize(width: width, height: host.fittingSize.height)
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = NSAppearance(named: .darkAqua)
        window.contentView = host
        host.layoutSubtreeIfNeeded()
        // Let SwiftUI finish its first pass before drawing.
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        host.layoutSubtreeIfNeeded()
        guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { log("couldn't render \(file.lastPathComponent)"); return false }
        host.cacheDisplay(in: host.bounds, to: rep)
        guard let png = rep.representation(using: .png, properties: [:]) else { return false }
        try? png.write(to: file)
        print("\(file.path)  \(Int(size.width))×\(Int(size.height)) pt")
        return true
    }

    private static func log(_ s: String) { print("render-server-switcher: \(s)") }

    private static func fail(_ s: String) -> Never {
        FileHandle.standardError.write(Data("render-server-switcher: \(s)\n".utf8))
        exit(1)
    }
}

/// The rows `ServerSwitcher`'s menu shows, as a static panel: every connection (✓ on the active one), then the
/// re-pair item when the active one needs it, "Pair a Server…", and "Remove ▸" when there are remotes.
private struct SwitcherMenuRows: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let active = store.connections.active
        MenuPanel {
            ForEach(store.connections.connections) { c in
                MenuRow(title: ServerSwitcher.title(c, active: c.id == active.id), glyph: ServerSwitcher.glyph(c),
                        highlighted: c.id == active.id)
            }
            Rectangle().fill(Theme.line).frame(height: 1).padding(.vertical, 4).padding(.horizontal, 6)
            if active.needsRepair { MenuRow(title: "Pair \(active.name) Again…") }
            MenuRow(title: "Pair a Server…")
            if !store.connections.remotes.isEmpty { MenuRow(title: "Remove", submenu: true) }
        }
    }
}

private struct MenuPanel<Content: View>: View {
    @ViewBuilder var content: Content

    var body: some View {
        VStack(alignment: .leading, spacing: 0) { content }
            .padding(5)
            .fixedSize()
            .background(Theme.raised, in: RoundedRectangle(cornerRadius: Theme.radiusMd))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusMd).stroke(Theme.ink5, lineWidth: 1))
    }
}

private struct MenuRow: View {
    var title: String
    var glyph: String?
    var highlighted = false
    var submenu = false

    var body: some View {
        HStack(spacing: 8) {
            if let glyph {
                Image(systemName: glyph).font(.system(size: 12)).frame(width: 16)
            }
            Text(title).font(Theme.font(13))
            Spacer(minLength: 24)
            if submenu { Image(systemName: "chevron.right").font(.system(size: 10, weight: .semibold)) }
        }
        .foregroundStyle(highlighted ? Color.white : Theme.textStrong)
        .padding(.horizontal, 8).padding(.vertical, 4)
        .frame(minWidth: 220, alignment: .leading)
        .background(highlighted ? Theme.accent : Color.clear, in: RoundedRectangle(cornerRadius: 4))
    }
}
