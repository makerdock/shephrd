import AppKit
import Foundation
import Observation

/// Updates (docs/API.md "Updates"). A window's server updates itself (`AppStore.serverUpdate`). The app is one for every
/// window and is always updated through the server on this Mac, which builds it: `AppUpdate.shared`.
extension AppStore {
    /// On every (re)connect, then hourly (`start()`'s minute timer). Nil while a server can't say (older).
    func loadServerUpdate() async {
        guard !demo else { return }
        let generation = serverGeneration
        do {
            let s = try await api.updateStatus(app: nil)
            guard serverGeneration == generation else { return }
            serverUpdate = s
            note(route: .update, nil)
        } catch {
            guard serverGeneration == generation else { return }
            note(route: .update, error)
        }
    }

    /// Tells the server to update and follows it until it is back (Settings → Updates and the mismatch overlay). What
    /// went wrong is in `serverUpdateProblem`.
    func updateServer() async {
        guard !demo, !serverUpdating else { return }
        let api = api, server = serverId, generation = serverGeneration
        serverUpdateProblem = nil
        serverUpdating = true
        defer { if serverGeneration == generation { serverUpdating = false } }
        // What runs now, so "back on another commit" can be told apart.
        let before = serverUpdate?.server.commit
        do {
            let s = try await api.updateServer()
            guard serverGeneration == generation else { return }
            serverUpdate = s
        } catch {
            if serverGeneration == generation { serverUpdateProblem = error.localizedDescription }
            return
        }
        // npm ci on a small box can take minutes; a server that is away is restarting.
        let deadline = Date().addingTimeInterval(15 * 60)
        while Date() < deadline, serverId == server, serverGeneration == generation {
            try? await Task.sleep(for: .seconds(2))
            guard let s = try? await api.updateStatus(app: nil), serverGeneration == generation else { continue }
            serverUpdate = s
            if s.running == nil, let problem = s.error {
                serverUpdateProblem = problem
                return
            }
            if s.server.commit != before { return await loadCompat() }
        }
        if serverGeneration == generation { serverUpdateProblem = "The server didn't come back on the new version. Check its log." }
    }

    /// An update is waiting: this window's server, or the app itself.
    var updateWaiting: Bool { serverUpdate?.server.canApply == true || AppUpdate.shared.status?.app?.canApply == true }
}

@Observable
@MainActor
final class AppUpdate {
    static let shared = AppUpdate()

    var status: UpdateStatus?
    private(set) var busy = false
    /// While it updates: the server's step for the app, else "Installing".
    var step: String? { busy ? (status?.running?.target == "app" ? status?.running?.step : nil) ?? "Installing" : nil }
    var error: String?
    /// The server on this Mac has no update routes, so it can't build the app.
    var localServerTooOld = false
    /// "Check for Updates…" and the sidebar's line open Settings on this tab.
    var settingsTab = SettingsTab.general

    /// The commit `bundle.sh` stamped; nil in a plain `swift run` (which can't be replaced).
    static let commit = Bundle.main.object(forInfoDictionaryKey: "ShephrdCommit") as? String
    static let version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"
    /// The server on this Mac, whatever this window shows.
    private var api: APIClient { APIClient() }

    /// This Mac is a client only (`MacMode.client`): there is no server here to build the app, so nothing here talks to
    /// localhost. The app is updated from its checkout instead (`mac/bundle.sh`), or by switching to local mode.
    static var clientOnly: Bool { UserDefaults.standard.string(forKey: MacMode.key) == MacMode.client.rawValue }
    static let clientOnlyNote = "This Mac runs Shephrd as a client only, so there is no server here to build app updates. Rebuild the app from its checkout (mac/bundle.sh), or run a server on this Mac (Settings → General)."

    /// Whether this process is an app bundle that can be swapped.
    static var isBundle: Bool { Bundle.main.bundleURL.pathExtension == "app" }

    /// Whether the app can be replaced with main's: a bundle of a commit that is all there is in it.
    static var isReplaceable: Bool { replaceableForRenders ?? (isBundle && commit.map { !$0.hasSuffix("-dirty") && $0 != "unknown" } == true) }
    /// `--render-mismatch` draws a replaceable app from a plain binary.
    static var replaceableForRenders: Bool?

    func load(check: Bool = false) async {
        if Self.clientOnly { status = nil; return }
        guard let commit = Self.commit, Self.isBundle else { return }
        do {
            status = check ? try await api.checkUpdates(app: commit) : try await api.updateStatus(app: commit)
            localServerTooOld = false
            if check { error = nil }
        } catch {
            if VersionMismatch.isMissingRoute(error) { localServerTooOld = true }
            if check { self.error = "Couldn't reach the server on this Mac: \(error.localizedDescription)" }
        }
    }

    /// Builds main's app on this Mac's server, then swaps it in and relaunches.
    func update() async {
        if Self.clientOnly { error = Self.clientOnlyNote; return }
        guard !busy, let commit = Self.commit, Self.isBundle else { return }
        busy = true
        error = nil
        defer { busy = false }
        do {
            var s = try await api.updateApp(app: commit)
            status = s
            while s.running?.target == "app" {
                try await Task.sleep(for: .seconds(2))
                s = try await api.updateStatus(app: commit)
                status = s
            }
            if let problem = s.error { throw UpdateProblem(message: problem) }
            guard let build = s.build else { throw UpdateProblem(message: "The build finished without an app.") }
            try await Self.install(URL(fileURLWithPath: build.path), expecting: build.commit, over: Bundle.main.bundleURL)
            Self.relaunch(Bundle.main.bundleURL)
        } catch {
            self.error = error.localizedDescription
        }
    }

    struct UpdateProblem: LocalizedError {
        var message: String
        var errorDescription: String? { message }
    }

    /// Checks that `built` is this app at `commit` and intact, then swaps it in. The old one is kept beside Shephrd's data.
    nonisolated static func install(_ built: URL, expecting commit: String, over target: URL,
                                    backups: URL = FileManager.default.homeDirectoryForCurrentUser.appending(path: ".shephrd/app-backup")) async throws {
        try await Task.detached {
            let info = NSDictionary(contentsOf: built.appending(path: "Contents/Info.plist"))
            guard info?["CFBundleIdentifier"] as? String == "dev.shephrd.mac", info?["ShephrdCommit"] as? String == commit else {
                throw UpdateProblem(message: "The built app isn't the one that was asked for, so it wasn't installed.")
            }
            guard run("/usr/bin/codesign", ["--verify", "--deep", "--strict", built.path]) else {
                throw UpdateProblem(message: "The built app's signature doesn't check out, so it wasn't installed.")
            }
            let fm = FileManager.default
            try fm.createDirectory(at: backups, withIntermediateDirectories: true)
            // A fixed name: one previous version is kept, and no other backup there is touched.
            let backup = backups.appending(path: "Shephrd-before-update.app")
            try? fm.removeItem(at: backup)
            guard run("/usr/bin/ditto", [target.path, backup.path]) else { throw UpdateProblem(message: "Couldn't back up the current app, so it wasn't replaced.") }
            // On the target's volume, so the swap is one rename.
            let staged = target.deletingLastPathComponent().appending(path: ".Shephrd-update.app")
            try? fm.removeItem(at: staged)
            defer { try? fm.removeItem(at: staged) }
            guard run("/usr/bin/ditto", [built.path, staged.path]) else { throw UpdateProblem(message: "Couldn't copy the new app next to the current one.") }
            _ = try fm.replaceItemAt(target, withItemAt: staged)
        }.value
    }

    /// Opens the app again once this process has quit.
    static func relaunch(_ app: URL) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/bin/sh")
        // Arguments, not text in the script: a path can't become shell.
        p.arguments = ["-c", "while /bin/kill -0 \"$1\" 2>/dev/null; do /bin/sleep 0.2; done; /usr/bin/open \"$2\"", "sh",
                       String(ProcessInfo.processInfo.processIdentifier), app.path]
        try? p.run()
        NSApp.terminate(nil)
    }

    nonisolated private static func run(_ tool: String, _ args: [String]) -> Bool {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: tool)
        p.arguments = args
        p.standardOutput = FileHandle.nullDevice
        p.standardError = FileHandle.nullDevice
        do { try p.run() } catch { return false }
        p.waitUntilExit()
        return p.terminationStatus == 0
    }
}
