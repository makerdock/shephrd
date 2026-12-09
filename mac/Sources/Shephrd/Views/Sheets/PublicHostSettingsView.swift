import AppKit
import SwiftUI

/// Settings → Artifact host: the public artifact host (docs/API.md "Public artifact host"). Off by default. Turning it on
/// opens a separate listener (port 4850) that serves every published artifact, read-only, behind one shared viewer
/// password, with the Agentation toolbar on each page; viewers' comments reach each Workspace's agent. This pane shows
/// where to open it and the password to hand out. Talks to `/api/public-host` on the active server (localhost only on the
/// server, so on a remote server it is managed on that box).
struct PublicHostSettingsView: View {
    @Environment(AppStore.self) private var store
    @State private var status: PublicHostStatus?
    @State private var error: String?
    @State private var busy = false
    @State private var confirmNewPassword = false
    private var api: APIClient { store.api }
    /// Off-screen renders pass the status in, since `.task` doesn't run there.
    private let snapshot: Bool

    init(initial: PublicHostStatus? = nil) {
        _status = State(initialValue: initial)
        snapshot = initial != nil
    }

    private let tick = Timer.publish(every: 10, on: .main, in: .common).autoconnect()

    var body: some View {
        SettingsPage(status: statusLine) { content }
        .environment(\.renderingSnapshot, snapshot)
        .motion(value: status?.enabled)
        .motion(value: status?.running)
        .motion(value: error)
        .task(id: store.serverId) {
            guard !snapshot else { return }
            status = nil
            await load()
        }
        .onReceive(tick) { _ in if !snapshot && !store.isRemote { Task { await load() } } }
        .alert("Make a new password?", isPresented: $confirmNewPassword) {
            Button("New password", role: .destructive) { run(PublicHostUpdate(regeneratePassword: true)) }
            Button("Cancel", role: .cancel) {}
        } message: {
            Text("Everyone who unlocked the pages has to enter it again.")
        }
    }

    /// The header's one line: off, serving (and where), or on but not running.
    private var statusLine: Text {
        if store.isRemote { return SettingsStatusText.make("", "Managed on \(store.serverName).") }
        guard let s = status else { return SettingsStatusText.make("", "Checking the host…") }
        if !s.enabled { return SettingsStatusText.make("Off.", "Nothing is served.") }
        if !s.running { return SettingsStatusText.make("On,", "", needs: "but not running.") }
        return SettingsStatusText.make("Serving", "on port \(s.port) behind one password.")
    }

    @ViewBuilder private var content: some View {
        if store.isRemote {
            SettingsNotice(text: "The artifact host is managed on \(store.serverName) itself: its settings aren't reachable from this Mac.", isError: false)
        } else {
            SettingsSection(title: "Host", footer: "Off by default. Serves every published artifact, read-only, on its own port (\(status?.port ?? 4850)) behind one password. Anyone with the password can read all of them and leave comments, which reach each Workspace's agent. It works on your tailnet; exposing it to the internet is a separate step.") {
                SettingsRow(icon: "globe", title: "Host my artifacts on a web page") {
                    Toggle("Host my artifacts on a web page", isOn: Binding(
                        get: { status?.enabled ?? false },
                        set: { on in run(PublicHostUpdate(enabled: on)) }
                    ))
                    .labelsHidden().toggleStyle(.settingsSwitch)
                    .disabled(status == nil || busy)
                }
                if let s = status, s.enabled, !s.running, let err = s.error {
                    SettingsRow(icon: "exclamationmark.triangle", title: "Not running", subtitle: err, tone: Theme.warning)
                        .motionTransition(Motion.item)
                }
            }

            if let s = status, s.enabled, s.running {
                Group {
                SettingsSection(title: "Open it at") {
                    ForEach(s.urls, id: \.self) { url in
                        SettingsRow(icon: "link", title: url, monoTitle: true) { Button("Copy") { copy(url) } }
                    }
                }
                SettingsSection(title: "Password", footer: "Every viewer types it once; their browser remembers it. It is also listed in Settings → Keys. \(s.commentsToday) comment\(s.commentsToday == 1 ? "" : "s") in the last 24 hours.") {
                    SettingsRow(icon: "lock", title: s.password ?? "…", monoTitle: true) {
                        HStack {
                            if let pw = s.password { Button("Copy") { copy(pw) } }
                            Button("New password…") { confirmNewPassword = true }.buttonStyle(.settingsGhost).disabled(busy)
                        }
                    }
                }
                }
                .motionTransition(Motion.item)
            }
        }
        if let error { SettingsNotice(text: error) }
    }

    private func copy(_ text: String) {
        NSPasteboard.general.clearContents()
        NSPasteboard.general.setString(text, forType: .string)
    }

    private func load() async {
        guard !store.isRemote else { return }
        do {
            status = try await api.publicHostStatus()
            error = nil
        } catch {
            self.error = "Couldn't reach the Shephrd server: \(error.localizedDescription)"
        }
    }

    private func run(_ update: PublicHostUpdate) {
        busy = true
        Task {
            do {
                status = try await api.updatePublicHost(update)
                error = nil
            } catch {
                self.error = error.localizedDescription
            }
            busy = false
        }
    }
}

/// `--render-public-host <dir>`: Settings → Artifact host off screen in three states from fixtures (no server): never
/// turned on, on and serving, and a listener that failed to start. A never-shown window and `cacheDisplay`, as
/// `KeysSnapshot`: `ImageRenderer` can't draw AppKit toggles and buttons.
@MainActor
enum PublicHostSnapshot {
    static let fixtures: [(String, String)] = [
        ("artifact-host-off.png", #"{"enabled": false, "running": false, "port": 4850, "urls": [], "password": null, "error": null, "commentsToday": 0}"#),
        ("artifact-host-on.png", #"{"enabled": true, "running": true, "port": 4850, "urls": ["http://100.64.0.1:4850", "http://shephrd-box.tail1234.ts.net:4850"], "password": "example-password-00", "error": null, "commentsToday": 3}"#),
        ("artifact-host-error.png", #"{"enabled": true, "running": false, "port": 4850, "urls": [], "password": "example-password-00", "error": "listen EADDRINUSE: address already in use :::4850", "commentsToday": 0}"#),
    ]

    static func renderAndExit(to dir: String) -> Never {
        let url = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: url, withIntermediateDirectories: true)
        for (name, json) in fixtures {
            guard let status = try? JSONDecoder().decode(PublicHostStatus.self, from: Data(json.utf8)) else {
                print("render-public-host: couldn't decode the \(name) fixture"); exit(1)
            }
            let view = PublicHostSettingsView(initial: status)
                .environment(\.settingsTitle, "Artifact host")
                .environment(AppStore(demo: true))
                .background(Theme.sheet)
                .environment(\.colorScheme, SnapshotLook.scheme)
            let host = NSHostingView(rootView: view)
            host.appearance = SnapshotLook.appearance
            let size = host.fittingSize
            let window = NSWindow(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless], backing: .buffered, defer: false)
            window.appearance = SnapshotLook.appearance
            window.contentView = host
            host.frame = NSRect(origin: .zero, size: size)
            host.layoutSubtreeIfNeeded()
            guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
            host.cacheDisplay(in: host.bounds, to: rep)
            guard let png = rep.representation(using: .png, properties: [:]) else { exit(1) }
            let file = url.appendingPathComponent(name)
            try? png.write(to: file)
            print(file.path)
        }
        exit(0)
    }
}
