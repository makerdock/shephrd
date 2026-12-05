import SwiftUI

enum SettingsTab: Hashable { case general, setup, updates, phone, apps, instabox, keys, agentTools, skills, supervisor, orchestrator, move, artifactHost }

/// Settings → Updates: this app and the window's server against main, what changed, and one button each. The server's
/// restarts it, so it is confirmed first.
struct UpdatesSettingsView: View {
    @Environment(AppStore.self) private var store
    @Environment(\.renderingSnapshot) private var rendering
    @State private var updater = AppUpdate.shared
    @State private var checking = false
    @State private var error: String?
    @State private var confirmServer = false
    /// The server is applying or restarting: keep asking until it is back on another commit (`AppStore.updateServer`).
    private var updating: Bool { store.serverUpdating }

    var body: some View {
        Group { if rendering { content } else { ScrollView { content } } }
        .frame(width: 600)
        .frame(minHeight: 420, alignment: .top)
        .task(id: store.serverId) {
            guard !rendering else { return }
            error = nil
            await store.loadServerUpdate()
            await updater.load()
        }
        .confirmationDialog("Update and restart \(store.serverName)?", isPresented: $confirmServer) {
            Button("Update and restart") {
                error = nil
                Task { await store.updateServer() }
            }
        } message: {
            Text("The server is away for a few seconds. Sessions in herdr keep running; a Workspace agent in the middle of a turn is interrupted.")
        }
    }

    private var content: some View {
        VStack(alignment: .leading, spacing: 22) {
            part("This app", version: AppUpdate.version, target: updater.status?.app, missing: appMissing,
                 command: appMissing != nil && updater.localServerTooOld && !(serverTooOld && !store.isRemote) ? .app : nil,
                 running: updater.step,
                 error: updater.error, action: "Update and relaunch") { Task { await updater.update() } }
            part(store.isRemote ? "Server: \(store.serverName)" : "Server on this Mac", version: store.server.server?.version ?? AppUpdate.version,
                 target: store.serverUpdate?.server,
                 missing: store.serverUpdate == nil ? "This server isn't saying how far it is behind." : nil,
                 command: serverTooOld ? .server : nil,
                 running: updating ? store.serverUpdate?.running?.step ?? "Restarting" : nil,
                 error: error ?? store.serverUpdateProblem ?? store.serverUpdate?.error, action: "Update and restart") { confirmServer = true }
            HStack(spacing: 10) {
                Button(checking ? "Checking…" : "Check now") { Task { await check() } }
                    .buttonStyle(QuietButtonStyle()).disabled(checking || updating)
                if let at = store.serverUpdate?.checkedAt {
                    Text("Last checked \(Date(timeIntervalSince1970: at / 1000).formatted(.relative(presentation: .named)))")
                        .font(Theme.font(12)).foregroundStyle(Theme.text)
                }
            }
        }
        .padding(20)
    }

    private var serverTooOld: Bool { store.missingRoutes.contains(.update) }

    private var appMissing: String? {
        if AppUpdate.clientOnly { return AppUpdate.clientOnlyNote }
        if !rendering, !AppUpdate.isBundle || AppUpdate.commit == nil { return "This build doesn't say which commit it is, so it can't be updated from here." }
        if updater.status != nil { return nil }
        return "The server on this Mac builds app updates, and it \(updater.localServerTooOld ? "has to be updated first" : "isn't answering")."
    }

    private func part(_ title: String, version: String, target: UpdateTarget?, missing: String?, command: VersionMismatch? = nil,
                      running: String?, error: String?, action: String, apply: @escaping () -> Void) -> some View {
        VStack(alignment: .leading, spacing: 8) {
            HStack(alignment: .firstTextBaseline) {
                Text(title).font(Theme.font(13, .semibold)).foregroundStyle(Theme.textStrong)
                Spacer()
                Text([version, target?.short].compactMap { $0 }.joined(separator: " · ")).font(Theme.mono(11.5)).foregroundStyle(Theme.text)
                    .textSelection(.enabled)
            }
            VStack(alignment: .leading, spacing: 10) {
                if let command {
                    VersionMismatchCard(mismatch: command)
                } else {
                    HStack(spacing: 10) {
                        if running != nil { Spinner(size: 13) }
                        Text(running.map { "\($0)…" } ?? missing ?? target?.summary ?? "")
                            .font(Theme.font(13)).foregroundStyle(Theme.textStrong)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 12)
                        if running == nil, target?.canApply == true {
                            Button(action, action: apply).buttonStyle(PrimaryButtonStyle())
                        }
                    }
                }
                if running == nil, let blocked = target?.blocked {
                    Text(blocked).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                }
                if let error, running == nil {
                    Text(error).font(Theme.font(12)).foregroundStyle(Theme.warning).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                }
                if let changes = target?.changes, target?.state == "available", !changes.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(changes.prefix(6), id: \.commit) { c in
                            Text(c.subject).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail)
                        }
                        if let behind = target?.behind, behind > 6 { Text("and \(behind - 6) more").font(Theme.font(12)).foregroundStyle(Theme.textFaint) }
                    }
                }
            }
            .padding(14)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(RoundedRectangle(cornerRadius: Theme.radiusWindow).fill(Theme.chrome))
            .overlay(RoundedRectangle(cornerRadius: Theme.radiusWindow).strokeBorder(Theme.line))
        }
    }

    private func check() async {
        checking = true
        defer { checking = false }
        error = nil
        let server = store.serverId
        do {
            let s = try await store.api.checkUpdates(app: nil)
            if store.serverId == server { store.serverUpdate = s }
        } catch {
            store.note(route: .update, error)
            if !VersionMismatch.isMissingRoute(error) { self.error = error.localizedDescription }
        }
        await updater.load(check: true)
    }
}

/// The sidebar footer's line while an update is waiting; opens Settings → Updates.
struct UpdateIndicator: View {
    @Environment(AppStore.self) private var store
    @Environment(\.openSettings) private var openSettings

    var body: some View {
        if store.mismatch != nil {
            line("exclamationmark.triangle.fill", Theme.warning, "Update needed", help: "This app and its server don't match") {
                store.mismatchDismissed = false
            }
        } else if store.updateWaiting {
            line("arrow.down.circle.fill", Theme.accent, "Update available", help: "What's new, and update") {
                AppUpdate.shared.settingsTab = .updates
                openSettings()
            }
        }
    }

    private func line(_ symbol: String, _ color: Color, _ text: String, help: String, action: @escaping () -> Void) -> some View {
        Button(action: action) {
            HStack(spacing: 8) {
                Image(systemName: symbol).font(.system(size: 10)).foregroundStyle(color).frame(width: 11)
                Text(text).font(Theme.font(12)).foregroundStyle(Theme.textStrong).lineLimit(1)
            }
        }
        .buttonStyle(.plain)
        .help(help)
    }
}

/// The app menu's "Check for Updates…".
struct CheckForUpdatesCommand: View {
    @Environment(\.openSettings) private var openSettings
    var body: some View {
        Button("Check for Updates…") {
            AppUpdate.shared.settingsTab = .updates
            openSettings()
            Task { await AppUpdate.shared.load(check: true) }
        }
    }
}

/// `--render-updates <dir>`: Settings → Updates off screen in each state, from fixtures, then exits.
@MainActor
enum UpdatesSnapshot {
    private static func target(_ state: String, _ subjects: [String] = [], apply: Bool = false, blocked: String? = nil) -> UpdateTarget {
        UpdateTarget(commit: "3582107a31c0", state: state, changes: subjects.enumerated().map { UpdateChange(commit: "\($0.offset)", subject: $0.element) },
                     behind: subjects.count, canApply: apply, blocked: blocked)
    }

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let now = Date().timeIntervalSince1970 * 1000 - 120_000
        func draw(_ name: String, server: UpdateTarget, app: UpdateTarget) {
            let store = AppStore(demo: true)
            store.serverUpdate = UpdateStatus(server: server, app: nil, latest: nil, checkedAt: now, running: nil, build: nil, error: nil)
            AppUpdate.shared.status = UpdateStatus(server: server, app: app, latest: nil, checkedAt: now, running: nil, build: nil, error: nil)
            let host = NSHostingView(rootView: UpdatesSettingsView().environment(store).environment(\.renderingSnapshot, true)
                .background(Theme.surface).environment(\.colorScheme, .dark))
            host.appearance = NSAppearance(named: .darkAqua)
            host.frame = NSRect(origin: .zero, size: host.fittingSize)
            let window = NSWindow(contentRect: host.frame, styleMask: [.borderless], backing: .buffered, defer: false)
            window.isReleasedWhenClosed = false
            window.contentView = host
            defer { window.contentView = nil; window.close() }
            host.layoutSubtreeIfNeeded()
            guard let rep = host.bitmapImageRepForCachingDisplay(in: host.bounds) else { exit(1) }
            host.cacheDisplay(in: host.bounds, to: rep)
            try? rep.representation(using: .png, properties: [:])?.write(to: out.appendingPathComponent("\(name).png"))
            print(name)
        }
        draw("1-available", server: target("available", ["Migrate local Sessions between harnesses", "Follow the primary harness in Workspace chats"], apply: true),
             app: target("available", ["Settings → Instabox"], apply: true))
        draw("2-current", server: target("current"), app: target("current"))
        draw("3-branch-and-blocked", server: target("available", ["Run the PA on Codex"], blocked: "Its checkout has uncommitted changes."), app: target("custom"))
        exit(0)
    }
}
