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
///   Revoke and forget ▸), drawn from `ServerSwitcher.title`/`glyph` (an `NSMenu` can't be opened off screen).
/// - `mac-phone-access.png`: Settings → Phone on the remote with an open phone code (its QR code holds the
///   `shephrd-mobile://pair` link naming the remote's listener).
/// - `mac-add-workspace.png`: "Reopen or add a Workspace" on the remote (path field, its known list).
///
/// Fixtures only (re-pair and expiry, M1), after the four above:
/// - `mac-switcher-expiry.png`: the switcher and its menu when the remote's pairing runs out in 2 days (the warning
///   under its name, "Re-pair shephrd-standin…" in the menu), and the label once its pairing lapsed.
/// - `mac-offline-repair.png`: the offline banner after the remote refused the token (401), with "Re-pair…".
/// - `mac-repair-sheet.png`: the re-pair sheet bound to the remote (names it and its current address), a new link pasted.
/// - `mac-repair-other.png`: the same sheet after the code turned out to be for another server: the warning and
///   "Add as Another Server".
/// - `mac-load-remote.png`: the sidebar's load footer on the remote's window: "shephrd-standin overloaded".
///
/// Revoke and forget (M6), fixtures only:
/// - `mac-revoke-confirm.png`: the "Revoke and forget <server>?" confirmation, and below it the "Couldn't reach" dialog
///   with "Forget anyway" and the note that the token stays valid until its expiry (the real dialog strings, drawn as
///   panels: a `confirmationDialog` can't be shown off screen).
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
            c = store.server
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
        guard render(store: store, lan: l, known: k, out: out) else { return false }
        return renderRepair(store: store, remote: remote, out: out)
    }

    /// The re-pair and expiry fixtures (M1): see the list at the top.
    private static func renderRepair(store fixtureStore: AppStore, remote: ServerConnection, out: URL) -> Bool {
        let now = Date()
        // A store on the remote, as a window on it has (`serverId` is fixed per store; `activate` doesn't move it).
        // Nothing connects: only `start()`/`switchServer` would.
        guard let prefs = UserDefaults(suiteName: suite) else { return false }
        let store = AppStore(demo: false, connections: fixtureStore.connections, prefs: prefs, serverId: remote.id)
        // Its stored expiry is 2 days off, and says nothing: the server slides it on use, so the Mac never reads it.
        var soon = remote
        soon.expiresAt = (now.timeIntervalSince1970 + 2 * 86_400 + 600) * 1000
        guard store.connections.add(soon, token: "fixture") else { return false }
        var lapsed = soon
        lapsed.needsRepair = true
        let expiry = VStack(alignment: .leading, spacing: 10) {
            ServerSwitcherLabel(active: store.server, now: now).padding(.horizontal, 10).frame(width: Theme.sidebarWidth)
            SwitcherMenuRows().padding(.leading, 14)
            Text("Once the server refused it (revoked, lapsed or a changed certificate):").font(Theme.font(11)).foregroundStyle(Theme.textFaint).padding(.leading, 14).padding(.top, 6)
            ServerSwitcherLabel(active: lapsed, now: now).padding(.horizontal, 10).frame(width: Theme.sidebarWidth)
        }
        .padding(.vertical, 10).padding(.trailing, 14)
        .background(Theme.canvas)
        var ok = write(expiry, width: nil, store: store, to: out.appendingPathComponent("mac-switcher-expiry.png"))

        // The server answered 401: `AppStore.serverUnauthorized` marks it and goes offline (no stream to stop here).
        store.connections.setNeedsRepair(remote.id)
        store.connection = .offline(reason: "\(remote.name) refused this Mac's token (revoked, or unused for 90 days). Pair it again.")
        let banner = VStack(spacing: 0) {
            OfflineBanner(reason: "\(remote.name) refused this Mac's token (revoked, or unused for 90 days). Pair it again.")
            Color.clear.frame(height: 12)
        }
        .background(Theme.surface)
        ok = writeHosted(banner, width: 960, store: store, to: out.appendingPathComponent("mac-offline-repair.png")) && ok

        let link = "shephrd://pair?url=https://shephrd-standin.tailnet.ts.net:4849&code=9QW4ERT7YU&fp=\(String(repeating: "cd", count: 32))&name=shephrd-standin"
        let sheetBackground = Color(nsColor: .windowBackgroundColor)
        ok = writeHosted(PairServerSheet(replacing: store.server, text: link).background(sheetBackground), width: 480, store: store,
                         to: out.appendingPathComponent("mac-repair-sheet.png")) && ok
        let otherLink = "shephrd://pair?url=https://100.101.102.200:4849&code=2HJK8MNP3Q&fp=\(String(repeating: "ef", count: 32))&name=spare-box"
        let warning = RepairMatch.different(name: "spare-box").warning(replacing: store.server.name)
        ok = writeHosted(PairServerSheet(replacing: store.server, text: otherLink, otherWarning: warning).background(sheetBackground), width: 480, store: store,
                         to: out.appendingPathComponent("mac-repair-other.png")) && ok

        store.connections.setNeedsRepair(remote.id, false)
        store.connection = .online
        store.systemLoad = LoadSnapshot.fixture("overloaded", perCore: 3.4, thermal: "fair", freeGB: 41.0)
        let load = LoadIndicator().padding(.horizontal, 14).padding(.vertical, 10)
            .frame(width: Theme.sidebarWidth, alignment: .leading).background(Theme.canvas)
        ok = write(load, width: Theme.sidebarWidth, store: store, to: out.appendingPathComponent("mac-load-remote.png")) && ok

        let dialogs = VStack(spacing: 18) {
            DialogPanel(title: "Revoke and forget \(remote.name)?", message: ServerSwitcher.removeMessage(remote, store.connections),
                        buttons: [("Revoke and forget", true), ("Cancel", false)])
            DialogPanel(title: "Couldn't reach \(remote.name)",
                        message: ServerSwitcher.unreachableMessage(remote, reason: "Couldn't reach \(remote.hostLabel)", now: now),
                        buttons: [("Forget anyway", true), ("Cancel", false)])
        }
        .padding(24).background(Theme.canvas)
        ok = write(dialogs, width: 420, store: store, to: out.appendingPathComponent("mac-revoke-confirm.png")) && ok
        return ok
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
            ServerSwitcherLabel(active: store.server).padding(.horizontal, 10).padding(.bottom, 6)
            SectionLabel(title: "Workspaces", count: workspaces.count).padding(.top, 6)
            VStack(spacing: 2) { ForEach(workspaces) { WorkspaceRow(workspace: $0) } }.padding(.horizontal, 10)
        }
        .padding(.bottom, 12)
        .frame(width: Theme.sidebarWidth)
        .background(Theme.canvas)
        var ok = write(header, width: Theme.sidebarWidth, store: store, to: out.appendingPathComponent("mac-switcher.png"))

        let menu = VStack(alignment: .leading, spacing: 4) {
            ServerSwitcherLabel(active: store.server).padding(.horizontal, 10).frame(width: Theme.sidebarWidth)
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
            .environment(\.colorScheme, RenderAppearance.scheme))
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
            .environment(\.colorScheme, RenderAppearance.scheme)
            .frame(width: width))
        host.appearance = RenderAppearance.ns
        let size = NSSize(width: width, height: host.fittingSize.height)
        host.frame = NSRect(origin: .zero, size: size)
        let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
        window.isReleasedWhenClosed = false
        window.appearance = RenderAppearance.ns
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
/// re-pair item when the active one needs it, "Pair a Server…", and "Revoke and forget ▸" when there are remotes.
private struct SwitcherMenuRows: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let active = store.server
        MenuPanel {
            ForEach(store.connections.connections) { c in
                MenuRow(title: ServerSwitcher.title(c, active: c.id == active.id), glyph: ServerSwitcher.glyph(c),
                        highlighted: c.id == active.id)
            }
            Rectangle().fill(Theme.line).frame(height: 1).padding(.vertical, 4).padding(.horizontal, 6)
            if ServerSwitcher.offersRepair(active) { MenuRow(title: "Re-pair \(active.name)…") }
            MenuRow(title: "Pair a Server…")
            if !store.connections.remotes.isEmpty { MenuRow(title: "Revoke and forget", submenu: true) }
        }
    }
}

/// A stand-in for a macOS confirmation dialog (title, message, stacked buttons; the destructive one first).
private struct DialogPanel: View {
    var title: String
    var message: String
    var buttons: [(label: String, destructive: Bool)]

    var body: some View {
        VStack(spacing: 10) {
            Image(systemName: "exclamationmark.triangle.fill").font(.system(size: 30)).foregroundStyle(Theme.warning)
            Text(title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong).multilineTextAlignment(.center)
            Text(message).font(Theme.font(11.5)).foregroundStyle(Theme.textFaint).multilineTextAlignment(.center)
                .fixedSize(horizontal: false, vertical: true)
            ForEach(Array(buttons.enumerated()), id: \.offset) { _, b in
                Text(b.label).font(Theme.font(12.5, .medium))
                    .foregroundStyle(b.destructive ? Theme.destructive : Theme.textStrong)
                    .frame(maxWidth: .infinity).padding(.vertical, 6)
                    .background(RoundedRectangle(cornerRadius: 6).fill(Theme.surface))
            }
        }
        .padding(20).frame(width: 300)
        .background(RoundedRectangle(cornerRadius: 12).fill(Theme.canvas).overlay(RoundedRectangle(cornerRadius: 12).stroke(Theme.line)))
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
