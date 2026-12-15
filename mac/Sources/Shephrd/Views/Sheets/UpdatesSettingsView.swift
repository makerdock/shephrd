import SwiftUI

enum SettingsTab: Hashable { case general, setup, updates, phone, apps, instabox, keys, agentTools, skills, supervisor, prodwatch, automations, orchestrator, move, artifactHost, memory }

/// Settings → Updates: this app against the newest GitHub Release (`AppUpdateCard`), and the window's server against main,
/// with one button each. The server's restarts it, so it is confirmed first.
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
        // Aqua redesign: a `SettingsPage`; "Check now" and when it was last checked are the header's controls.
        SettingsPage(status: statusLine, controls: {
            HStack(spacing: 10) {
                if let at = [store.serverUpdate?.checkedAt.map { Date(timeIntervalSince1970: $0 / 1000) }, updater.checkedAt].compactMap({ $0 }).max() {
                    Text("Checked \(at.formatted(.relative(presentation: .named)))")
                        .font(Theme.font(12)).foregroundStyle(Theme.text)
                }
                Button(checking ? "Checking…" : "Check now") { Task { await check() } }
                    .disabled(checking || updating || updater.busy)
            }
        }) { content }
        .motion(value: updater.available)
        .motion(value: updater.busy)
        .motion(value: updater.error ?? updater.checkError ?? updater.rolledBack)
        .motion(value: store.serverUpdate?.server.state)
        .motion(value: updating)
        .motion(value: error ?? store.serverUpdateProblem ?? store.serverUpdate?.error)
        .motion(Motion.quick, value: checking)
        .task(id: store.serverId) {
            guard !rendering else { return }
            error = nil
            await store.loadServerUpdate()
            updater.proxy = ReleaseProxy(api: store.api)
            if updater.checkedAt == nil { await updater.check() }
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

    /// "App up to date. Server is 3 commits behind main.": the part that waits on you in the accent colour.
    private var statusLine: Text {
        let app = updater.available ? "" : "App up to date."
        let appNeeds = updater.available ? (updater.newer.map { "Version \($0.version) is ready to install." } ?? "An update is ready to install.") : nil
        let behind = store.serverUpdate?.server.behind ?? 0
        if store.serverUpdate?.server.canApply == true {
            return SettingsStatusText.make(app, appNeeds ?? "", needs: "Server is \(behind) commit\(behind == 1 ? "" : "s") behind main.")
        }
        return SettingsStatusText.make(app, updating ? "Server is restarting." : "", needs: appNeeds)
    }

    @ViewBuilder private var content: some View {
            AppUpdateCard(updater: updater)
            part(store.isRemote ? "Server: \(store.serverName)" : "Server on this Mac", version: store.server.server?.version ?? AppUpdate.version,
                 target: store.serverUpdate?.server,
                 missing: store.serverUpdate == nil ? "This server isn't saying how far it is behind." : nil,
                 command: serverTooOld ? .server : nil,
                 running: updating ? store.serverUpdate?.running?.step ?? "Restarting" : nil,
                 error: error ?? store.serverUpdateProblem ?? store.serverUpdate?.error, action: "Update and restart") { confirmServer = true }
    }

    private var serverTooOld: Bool { store.missingRoutes.contains(.update) }

    private func part(_ title: String, version: String, target: UpdateTarget?, missing: String?, command: VersionMismatch? = nil,
                      running: String?, error: String?, action: String, apply: @escaping () -> Void) -> some View {
        SettingsSection(title: title, trailing: {
            Text([version, target?.short].compactMap { $0 }.joined(separator: " · ")).font(Theme.mono(11.5)).foregroundStyle(Theme.text)
                .textSelection(.enabled)
        }) {
            SettingsRowFrame {
            VStack(alignment: .leading, spacing: 10) {
                if let command {
                    VersionMismatchCard(mismatch: command)
                } else {
                    HStack(spacing: 10) {
                        if running != nil { Spinner(size: 13) }
                        Text(running.map { "\($0)…" } ?? missing ?? target?.summary ?? "")
                            .font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong)
                            .fixedSize(horizontal: false, vertical: true)
                        Spacer(minLength: 12)
                        if running == nil, target?.canApply == true {
                            // The update waits on you: the aqua button.
                            Button(action, action: apply).buttonStyle(.settingsNeed).motionTransition(Motion.item)
                        }
                    }
                }
                if running == nil, let blocked = target?.blocked {
                    Text(blocked).font(Theme.font(12)).foregroundStyle(Theme.text).fixedSize(horizontal: false, vertical: true)
                }
                if let error, running == nil {
                    Text(error).font(Theme.font(12)).foregroundStyle(Theme.warning).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                        .motionTransition(Motion.item)
                }
                if let changes = target?.changes, target?.state == "available", !changes.isEmpty {
                    VStack(alignment: .leading, spacing: 4) {
                        ForEach(changes.prefix(6), id: \.commit) { c in
                            Text(c.subject).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(1).truncationMode(.tail)
                        }
                        if let behind = target?.behind, behind > 6 { Text("and \(behind - 6) more").font(Theme.font(12)).foregroundStyle(Theme.textFaint) }
                    }
                    .motionTransition(Motion.item)
                }
            }
            }
        }
    }

    private func check() async {
        checking = true
        defer { checking = false }
        error = nil
        let server = store.serverId
        do {
            let s = try await store.api.checkUpdates()
            if store.serverId == server { store.serverUpdate = s }
        } catch {
            store.note(route: .update, error)
            if !VersionMismatch.isMissingRoute(error) { self.error = error.localizedDescription }
        }
        await updater.check()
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
        } else if let step = AppUpdate.shared.step {
            line("arrow.down.circle.fill", Theme.accent, "Updating · \(step)", help: "Installing the new version") {
                AppUpdate.shared.settingsTab = .updates
                openSettings()
            }
        } else if store.updateWaiting {
            line("arrow.down.circle.fill", Theme.accent, AppUpdate.shared.newer.map { "Update available · \($0.version)" } ?? "Update available", help: "What's new, and update") {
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
            Task { await AppUpdate.shared.check() }
        }
    }
}

/// This app's card: the version it runs, the newest release, its notes, and install with its progress, errors and retry.
struct AppUpdateCard: View {
    var updater: AppUpdate

    var body: some View {
        // Aqua redesign: a section (bold label, the version in mono at its right, an ink rule) instead of a card.
        SettingsSection(title: "This app", trailing: {
            Text(AppUpdate.versionLine).font(Theme.mono(11.5)).foregroundStyle(Theme.text).textSelection(.enabled)
        }) {
            SettingsRowFrame {
            VStack(alignment: .leading, spacing: 10) {
                HStack(spacing: 10) {
                    if updater.busy || updater.checking { Spinner(size: 13) }
                    Text(headline).font(Theme.font(14, .semibold)).foregroundStyle(Theme.textStrong).fixedSize(horizontal: false, vertical: true)
                        .contentTransition(.opacity)
                    Spacer(minLength: 12)
                    if !updater.busy, updater.available, AppUpdate.isReplaceable {
                        // A release waiting to be installed waits on you: the aqua button.
                        Button(updater.error == nil ? "Install & relaunch" : "Try again") { Task { await updater.install() } }.buttonStyle(.settingsNeed)
                            .motionTransition(Motion.item)
                    } else if !updater.busy, updater.error == nil, updater.checkError != nil {
                        Button("Try again") { Task { await updater.check() } }.buttonStyle(.settings)
                    }
                }
                if case .downloading(let fraction)? = updater.stage {
                    ProgressView(value: fraction).progressViewStyle(.linear).tint(Theme.ink).motionTransition(Motion.item)
                }
                if !updater.busy, let error = updater.error ?? updater.checkError ?? updater.rolledBack {
                    Text(error).font(Theme.font(12)).foregroundStyle(Theme.warning).fixedSize(horizontal: false, vertical: true).textSelection(.enabled)
                        .motionTransition(Motion.item)
                }
                if let release = updater.newer, !updater.busy {
                    let lines = release.notesLines
                    if !lines.isEmpty {
                        VStack(alignment: .leading, spacing: 4) {
                            ForEach(Array(lines.prefix(8).enumerated()), id: \.offset) { _, line in
                                Text(line).font(Theme.font(12)).foregroundStyle(Theme.text).lineLimit(2).truncationMode(.tail)
                            }
                            if lines.count > 8 { Text("and \(lines.count - 8) more").font(Theme.font(12)).foregroundStyle(Theme.textFaint) }
                        }
                    }
                    if let url = URL(string: release.url), url.scheme == "https" {
                        Link("Release page", destination: url).font(Theme.font(12)).tint(Theme.accent)
                    }
                }
            }
            }
        }
    }

    private var headline: String {
        if let stage = updater.stage, let release = updater.newer { return "Installing \(release.version) · \(stage.text)…" }
        if updater.checking, updater.latest == nil { return "Checking GitHub…" }
        if let release = updater.newer {
            let when = release.published.map { " · \($0.formatted(.relative(presentation: .named)))" } ?? ""
            return "Version \(release.version) is available\(when)"
        }
        if updater.error != nil || updater.checkError != nil { return updater.checkedAt == nil ? "Couldn't check for updates" : "Up to date" }
        if updater.checkedAt == nil { return "Not checked yet" }
        return updater.latest == nil ? "No release is published yet" : "Up to date"
    }
}

/// `--render-updates <dir>`: Settings → Updates off screen in each state, from fixtures, then exits.
@MainActor
enum UpdatesSnapshot {
    private static func target(_ state: String, _ subjects: [String] = [], apply: Bool = false, blocked: String? = nil) -> UpdateTarget {
        UpdateTarget(commit: "3582107a31c0", state: state, changes: subjects.enumerated().map { UpdateChange(commit: "\($0.offset)", subject: $0.element) },
                     behind: subjects.count, canApply: apply, blocked: blocked)
    }

    private static let release = ReleaseInfo(
        tag: "v0.3.0", version: "0.3.0", name: "Shephrd 0.3.0",
        notes: """
        ## What's Changed
        * fix: Mac app hangs — another pane's message no longer re-evaluates every open chat's lazy transcript by @user in #330
        * feat: paste uploads in the composer by @user in #273
        * feat: public artifact host with Agentation comments by @user in #333
        **Full Changelog**: https://github.com/makerdock/shephrd/compare/v0.2.0...v0.3.0
        """,
        publishedAt: ISO8601DateFormatter().string(from: Date().addingTimeInterval(-3600 * 5)), url: "https://github.com/makerdock/shephrd/releases/tag/v0.3.0", assets: [])

    static func renderAndExit(to dir: String) -> Never {
        let out = URL(fileURLWithPath: dir, isDirectory: true)
        try? FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
        let now = Date().timeIntervalSince1970 * 1000 - 120_000
        AppUpdate.installableForRenders = true
        AppUpdate.version = "0.2.0"; AppUpdate.build = "41"; AppUpdate.commit = "86a58224ab9c1d2e3f405162738495a6b7c8d9e0"
        func draw(_ name: String, server: UpdateTarget, _ edit: (AppUpdate) -> Void) {
            let store = AppStore(demo: true)
            store.serverUpdate = UpdateStatus(server: server, latest: nil, checkedAt: now, running: nil, error: nil)
            let updater = AppUpdate.shared
            updater.latest = nil; updater.stage = nil; updater.error = nil; updater.checkError = nil; updater.rolledBack = nil
            updater.checkedAt = Date().addingTimeInterval(-120)
            edit(updater)
            let host = NSHostingView(rootView: UpdatesSettingsView().environment(store).environment(\.renderingSnapshot, true)
                .environment(\.settingsTitle, "Updates").background(Theme.sheet).environment(\.colorScheme, SnapshotLook.scheme))
            host.appearance = SnapshotLook.appearance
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
        let server = target("available", ["Migrate local Sessions between harnesses", "Follow the primary harness in Workspace chats"], apply: true)
        draw("1-available", server: server) { $0.latest = release }
        draw("2-downloading", server: target("current")) { $0.latest = release; $0.stage = .downloading(0.42) }
        draw("3-verifying", server: target("current")) { $0.latest = release; $0.stage = .verifying }
        draw("4-failed-retry", server: target("current")) {
            $0.latest = release
            $0.error = "The download failed (HTTP 502). Check the connection and try again."
        }
        draw("5-up-to-date", server: target("current")) { $0.latest = ReleaseInfo(tag: "v0.2.0", version: "0.2.0", name: "0.2.0", notes: "", publishedAt: nil, url: "", assets: []) }
        draw("6-not-writable", server: target("current")) {
            $0.latest = release
            $0.error = "Shephrd can't replace itself in /Applications: that folder isn't writable for this account. Move Shephrd.app to ~/Applications (or fix the folder's permissions), then try again."
        }
        draw("7-rolled-back", server: target("current")) {
            $0.latest = ReleaseInfo(tag: "v0.2.0", version: "0.2.0", name: "0.2.0", notes: "", publishedAt: nil, url: "", assets: [])
            $0.rolledBack = "Version 0.3.0 didn't start, so Shephrd went back to 0.2.0."
        }
        exit(0)
    }
}
