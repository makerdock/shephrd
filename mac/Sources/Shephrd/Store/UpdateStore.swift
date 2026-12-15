import AppKit
import Foundation
import Observation

/// Updates (docs/API.md "Updates", "App releases"). A window's server updates itself (`AppStore.serverUpdate`). The app is one
/// for every window and installs GitHub Releases itself: `AppUpdate.shared`.
extension AppStore {
    /// On every (re)connect, then hourly (`start()`'s minute timer). Nil while a server can't say (older).
    func loadServerUpdate() async {
        guard !demo else { return }
        let generation = serverGeneration
        do {
            let s = try await api.updateStatus()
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
            guard let s = try? await api.updateStatus(), serverGeneration == generation else { continue }
            serverUpdate = s
            if s.running == nil, let problem = s.error {
                serverUpdateProblem = problem
                return
            }
            if s.server.commit != before { return await loadCompat() }
        }
        if serverGeneration == generation { serverUpdateProblem = "The server didn't come back on the new version. Check its log." }
    }

    /// The server's own word on the stream (`server-lifecycle`): kept for the banner (`serverNotice`). `ready` and nil take
    /// it down. A `restarting` that is never followed by a reconnect expires after `lifecycleGrace`, so a server that
    /// didn't come back shows as unreachable again, with its Re-pair button.
    func applyLifecycle(_ lifecycle: ServerLifecycle?) {
        lifecycleExpiry?.cancel()
        lifecycleExpiry = nil
        guard let lifecycle, lifecycle.phase != "ready" else {
            if serverLifecycle != nil { serverLifecycle = nil }
            // The update is over: a `running` read in the middle of it would keep the banner up until the hourly load.
            if lifecycle != nil, serverUpdate?.running != nil { serverUpdate?.running = nil }
            return
        }
        serverLifecycle = lifecycle
        DevTrace.log(.info, lifecycle.phase == "restarting" ? "\(serverName) says it is restarting" : "\(serverName) is updating: \(lifecycle.step ?? "…")")
        guard lifecycle.phase == "restarting" else { return }
        lifecycleExpiry = Task { [weak self] in
            try? await Task.sleep(for: Self.lifecycleGrace)
            guard !Task.isCancelled, let self, self.serverLifecycle == lifecycle else { return }
            self.serverLifecycle = nil
        }
    }

    /// How long "restarting" is believed without the server coming back. A restart is seconds; a stuck stop was 95 s.
    static let lifecycleGrace: Duration = .seconds(180)

    /// The banner while the server is busy with itself, nil otherwise (`ServerNotice.of`).
    var serverNotice: ServerNotice? {
        var offline = false
        if case .offline = connection { offline = true }
        return ServerNotice.of(offline: offline, online: connection == .online, lifecycle: serverLifecycle,
                               requested: serverUpdating, running: serverUpdate?.running?.step)
    }

    /// An update is waiting: this window's server, or the app itself.
    var updateWaiting: Bool { serverUpdate?.server.canApply == true || AppUpdate.shared.available }
}

/// How the app reads releases of a private repo: through the paired server's `gh` login (docs/API.md "App releases"). The
/// server answers metadata and a signed address; the app never sees a token.
struct ReleaseProxy {
    var latest: () async throws -> ReleaseInfo?
    var assetURL: (Int) async throws -> URL

    init(api: APIClient) {
        latest = { try await api.latestRelease().release }
        assetURL = { id in
            let d = try await api.releaseDownload(id: id)
            guard let url = URL(string: d.url), url.scheme == "https" else { throw InstallProblem(message: "The server gave an address that isn't https.") }
            return url
        }
    }

    init(latest: @escaping () async throws -> ReleaseInfo?, assetURL: @escaping (Int) async throws -> URL) {
        self.latest = latest
        self.assetURL = assetURL
    }
}

/// The Mac app's own updates: the newest GitHub Release against the running version, and installing it.
@Observable
@MainActor
final class AppUpdate {
    static let shared = AppUpdate()

    /// Where the releases are. Public: read unauthenticated; private: through the paired server (`ReleaseProxy`).
    nonisolated static let repo = "makerdock/shephrd"
    static let checkInterval: Duration = .seconds(4 * 3600)

    /// Where an install is.
    enum Stage: Equatable {
        case downloading(Double)
        case verifying, unpacking, installing, relaunching

        var text: String {
            switch self {
            case .downloading(let f): return f > 0 ? "Downloading \(Int(f * 100))%" : "Downloading"
            case .verifying: return "Verifying the download"
            case .unpacking: return "Unpacking"
            case .installing: return "Installing"
            case .relaunching: return "Relaunching"
            }
        }
    }

    /// The newest release GitHub has, newer or not; nil before the first answer and when there is none.
    var latest: ReleaseInfo?
    /// A check has answered (so "up to date" is true, and not just unknown).
    var checkedAt: Date?
    private(set) var checking = false
    var stage: Stage?
    /// What went wrong with the last install; kept with the release so "Try again" has something to retry.
    var error: String?
    /// What went wrong reading releases.
    var checkError: String?
    /// A relaunch that had to go back (`AppInstaller.confirmLaunch`).
    var rolledBack: String?
    /// Set by whichever window's server connected last, for a private repo.
    var proxy: ReleaseProxy?
    /// "Check for Updates…" and the sidebar's line open Settings on this tab.
    var settingsTab = SettingsTab.general
    /// The release came through the server (a private repo), so its assets do too.
    @ObservationIgnored private var viaServer = false
    @ObservationIgnored private var loop: Task<Void, Never>?
    @ObservationIgnored var session: URLSession = .shared

    static var info: [String: Any] { Bundle.main.infoDictionary ?? [:] }
    /// The commit `bundle.sh` stamped; nil in a plain `swift run`.
    /// `--render-*` sets all three: a plain binary has no Info.plist to say them.
    static var commit = Bundle.main.object(forInfoDictionaryKey: "ShephrdCommit") as? String
    static var version = Bundle.main.object(forInfoDictionaryKey: "CFBundleShortVersionString") as? String ?? "dev"
    static var build = Bundle.main.object(forInfoDictionaryKey: "CFBundleVersion") as? String
    /// "0.2.0 (12, a1b2c3d)".
    static var versionLine: String { AppVersion.display(version: version, build: build, commit: commit) }

    /// Whether this process is an app bundle that can be swapped (a `swift run` binary can't).
    static var isAppBundle: Bool { Bundle.main.bundleURL.pathExtension == "app" }
    /// `--render-*` draws an installable app from a plain binary.
    static var installableForRenders: Bool?
    static var isReplaceable: Bool { installableForRenders ?? isAppBundle }

    var busy: Bool { stage != nil }
    var step: String? { stage?.text }
    /// A release newer than this one is waiting.
    var available: Bool { newer != nil }
    var newer: ReleaseInfo? { latest.flatMap { $0.isNewer(than: Self.version) ? $0 : nil } }
    /// What the mismatch rule asks: nil until a check has answered.
    var updateKnown: Bool? { checkedAt == nil ? nil : available }

    // MARK: Checking

    /// On launch, then every 4 hours; one loop however often it is called.
    func startChecking() {
        guard loop == nil, Self.isAppBundle else { return }
        if let note = AppInstaller.confirmLaunch(version: Self.version) { rolledBack = note }
        loop = Task { [weak self] in
            while !Task.isCancelled {
                await self?.check()
                try? await Task.sleep(for: Self.checkInterval)
            }
        }
    }

    /// Reads the newest release. GitHub first, unauthenticated; a private repo answers 404, so then the paired server.
    func check() async {
        guard !checking, !busy else { return }
        checking = true
        defer { checking = false }
        do {
            latest = try await fetchLatest()
            checkError = nil
            checkedAt = Date()
        } catch {
            checkError = error.localizedDescription
        }
    }

    private func fetchLatest() async throws -> ReleaseInfo? {
        var request = URLRequest(url: URL(string: "https://api.github.com/repos/\(Self.repo)/releases/latest")!, timeoutInterval: 20)
        request.setValue("application/vnd.github+json", forHTTPHeaderField: "Accept")
        request.setValue("Shephrd/\(Self.version)", forHTTPHeaderField: "User-Agent")
        var direct: Error?
        do {
            let (data, response) = try await session.data(for: request)
            switch (response as? HTTPURLResponse)?.statusCode ?? 0 {
            case 200:
                viaServer = false
                return ReleaseInfo.fromGitHub(data)
            // 404: a private repo (or no release yet), 403/429: the anonymous rate limit. The server's login may do better.
            case 403, 404, 429: break
            case let code: direct = InstallProblem(message: "GitHub answered HTTP \(code).")
            }
        } catch { direct = error }
        if let proxy {
            do {
                let release = try await proxy.latest()
                viaServer = true
                return release
            } catch { throw direct ?? error }
        }
        if let direct { throw direct }
        // Nothing to ask: the repo is private (or empty) and no server is connected to read it for us.
        return nil
    }

    // MARK: Installing

    /// Downloads the newest release, checks it and swaps it in, then relaunches into it.
    func install() async {
        guard !busy, let release = newer else { return }
        guard Self.isReplaceable else { error = "This build isn't an app bundle, so it can't replace itself. Run scripts/bundle.sh, or install a release."; return }
        error = nil
        rolledBack = nil
        let target = Bundle.main.bundleURL
        do {
            try BundleSwap.checkWritable(target)
            guard let zip = release.zip, let sum = release.checksum else { throw InstallProblem(message: "Release \(release.tag) has no app download. It may still be uploading.") }
            let work = AppInstaller.stateDir.appending(path: release.version)
            try? FileManager.default.removeItem(at: work)
            try FileManager.default.createDirectory(at: work, withIntermediateDirectories: true)
            defer { try? FileManager.default.removeItem(at: work) }

            stage = .downloading(0)
            let zipURL = try await resolve(zip), sumURL = try await resolve(sum)
            let expected = try await text(sumURL, name: zip.name)
            let file = work.appending(path: zip.name)
            try await download(zipURL, to: file)

            stage = .verifying
            let actual = try await Task.detached { try Checksum.sha256(of: file) }.value
            guard actual == expected else { throw InstallProblem(message: "The download is damaged (its checksum doesn't match the release's), so it wasn't installed.") }

            stage = .unpacking
            // Beside the app: the swap is a rename, so both have to be on one volume.
            let staging = target.deletingLastPathComponent().appending(path: ".Shephrd-update")
            let version = release.version
            let staged = try await Task.detached { try AppInstaller.unpack(file, into: staging, version: version, running: target) }.value
            defer { try? FileManager.default.removeItem(at: staging) }

            stage = .installing
            try BundleSwap.swap(current: target, staged: staged, previous: BundleSwap.previous(of: target))

            stage = .relaunching
            AppInstaller.relaunch(target, version: release.version)
            NSApp.terminate(nil)
        } catch {
            stage = nil
            self.error = error.localizedDescription
        }
    }

    /// The address to fetch an asset from: its public one, or a signed one from the server for a private repo.
    private func resolve(_ asset: ReleaseAsset) async throws -> URL {
        if let proxy, viaServer { return try await proxy.assetURL(asset.id) }
        guard let url = URL(string: asset.url), url.scheme == "https" else { throw InstallProblem(message: "The release has no download address.") }
        return url
    }

    private func text(_ url: URL, name: String) async throws -> String {
        let (data, _) = try await withRetries { try await self.session.data(from: url) }
        guard let hash = Checksum.parse(String(decoding: data, as: UTF8.self), for: name) else { throw InstallProblem(message: "The release's checksum file isn't readable.") }
        return hash
    }

    private func download(_ url: URL, to file: URL) async throws {
        let progress = DownloadProgress { [weak self] f in Task { @MainActor in if case .downloading = self?.stage { self?.stage = .downloading(f) } } }
        let (temp, _) = try await withRetries { try await self.session.download(from: url, delegate: progress) }
        try? FileManager.default.removeItem(at: file)
        try FileManager.default.moveItem(at: temp, to: file)
    }

    /// Three tries with a short wait between: a flaky connection shouldn't end an install. A refusal (4xx) isn't retried.
    private func withRetries<T>(_ work: () async throws -> (T, URLResponse)) async throws -> (T, URLResponse) {
        var last: Error = InstallProblem(message: "The download failed.")
        for attempt in 0..<3 {
            if attempt > 0 { try await Task.sleep(for: .seconds(Double(attempt) * 2)) }
            do {
                let (value, response) = try await work()
                let code = (response as? HTTPURLResponse)?.statusCode ?? 200
                if code == 200 { return (value, response) }
                last = InstallProblem(message: "The download failed (HTTP \(code)).")
                if (400..<500).contains(code) && code != 429 { throw last }
            } catch is CancellationError { throw CancellationError() } catch let e as InstallProblem { throw e } catch { last = error }
        }
        throw last
    }
}

/// Reports a download's fraction as it comes.
private final class DownloadProgress: NSObject, URLSessionDownloadDelegate, @unchecked Sendable {
    let report: @Sendable (Double) -> Void
    init(_ report: @escaping @Sendable (Double) -> Void) { self.report = report }
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didWriteData _: Int64, totalBytesWritten: Int64, totalBytesExpectedToWrite: Int64) {
        if totalBytesExpectedToWrite > 0 { report(Double(totalBytesWritten) / Double(totalBytesExpectedToWrite)) }
    }
    func urlSession(_ session: URLSession, downloadTask: URLSessionDownloadTask, didFinishDownloadingTo location: URL) {}
}
