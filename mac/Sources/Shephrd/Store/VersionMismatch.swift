import Foundation

/// What this app works with; the server's side is `ApiCompat` (packages/shared/src/server.ts says when to raise either).
enum AppCompat {
    static let level = 1
    /// The oldest server level this app works with.
    static let minServer = 1
    /// GET routes it can't do without. A server without one is older than API levels.
    static let requiredRoutes = Set(RequiredRoute.allCases)
}

/// A GET route this app can't do without (`GET /api/<rawValue>`); both shipped in #214, before API levels.
enum RequiredRoute: String, CaseIterable, Sendable {
    case setup, update
}

/// Which side is too old for the other.
enum VersionMismatch: Equatable {
    case server, app

    /// Everything the rule looks at. Nothing the server refused or failed to answer is in here, so a server that is down,
    /// failing or refusing the token is never called old.
    struct Facts {
        /// This is a Shephrd server, and it is answering.
        var answering = true
        var api: ApiCompat?
        /// Required routes it answered "no such route" to.
        var missing: Set<RequiredRoute> = []
        /// What it says of itself; nil when it can't say.
        var server: UpdateTarget?
        /// This app against main, from the server on this Mac; nil when it can't say.
        var app: UpdateTarget?
        /// This process is an app bundle of a clean commit: one that can be swapped.
        var appReplaceable = true
        var appLevel = AppCompat.level
        var minServer = AppCompat.minServer

        /// A server from before levels that has the required routes works with level 1.
        private var level: Int { api?.level ?? 1 }
        var serverBehind: Bool { !missing.isDisjoint(with: AppCompat.requiredRoutes) || level < minServer }
        var appBehind: Bool { (api?.minApp ?? 1) > appLevel }
    }

    /// Being some commits behind main is not a mismatch: both sides have to be unable to work together, and main has to be
    /// able to fix it. So a branch build (`custom`) never counts, and neither does a side that already runs main.
    static func decide(_ f: Facts) -> VersionMismatch? {
        guard f.answering else { return nil }
        if f.serverBehind {
            // Without `update` it can't say what it is. Until it has answered either way, nothing is decided.
            if f.missing.contains(.update) { return .server }
            guard let t = f.server, t.mainWouldHelp else { return nil }
            return .server
        }
        if f.appBehind, f.appReplaceable, f.app?.mainWouldHelp != false { return .app }
        return nil
    }

    /// Express's own answer to a path no route has. The API's 404s about a thing ("no such idea", "not available over
    /// Wi-Fi") say so in `{error}`, and aren't about the server's version.
    static func isMissingRoute(_ error: Error) -> Bool {
        guard case APIClient.APIError.http(404, let body) = error else { return false }
        return body.range(of: "Cannot [A-Z]+ /", options: .regularExpression) != nil
    }
}

extension UpdateTarget {
    fileprivate var mainWouldHelp: Bool { state != "custom" && (state != "current" || canApply) }
}

/// Where a mismatch is in being fixed: what its card shows (`VersionMismatchCard`).
enum MismatchPhase: Equatable {
    case ready
    case updating(String)
    case failed(String)
    /// The server can't be told to update: the command that does it.
    case command(String)
}

/// The one line that updates a server with no update route, for Terminal on this Mac. Fixed text: only the host of a
/// paired server goes in, and only when it is nothing but a host.
enum UpdateCommand {
    private static let pull = "git pull --ff-only origin main && npm ci --include=dev"
    private static let mac = "cd \"$(plutil -extract WorkingDirectory raw ~/Library/LaunchAgents/dev.shephrd.server.plist)/..\" && \(pull) && launchctl kickstart -k gui/$(id -u)/dev.shephrd.server"

    /// `host` nil is the server on this Mac. `os` nil is a box paired before servers said: those are Linux.
    static func text(host: String?, os: String?) -> String {
        guard let host else { return mac }
        let onMac = os == "darwin"
        // Over root, as deploy/vps/install.sh sets a box up: the unit and its checkout are root's, or, on a box installed
        // before that, the `shephrd` user's while its unit is still enabled.
        let linux = "export XDG_RUNTIME_DIR=/run/user/$(id -u) && cd $(systemctl --user show shephrd -p WorkingDirectory --value)/.. && \(pull) && systemctl --user restart shephrd"
        guard isHost(host) else { return onMac ? mac : linux }
        if onMac { return "ssh \(host) 'zsh -lc '\\''\(mac)'\\'''" }
        let owner = "u=root; [ -e ~shephrd/.config/systemd/user/default.target.wants/shephrd.service ] && u=shephrd; "
        return "ssh root@\(host) '\(owner)runuser -l $u -c \"\(linux.replacingOccurrences(of: "$", with: "\\$"))\"'"
    }

    /// A name or an address, so it can't become another argument or more shell.
    static func isHost(_ s: String) -> Bool {
        s.range(of: "^[A-Za-z0-9][A-Za-z0-9.:-]*$", options: .regularExpression) != nil
    }
}

extension AppStore {
    /// This window's server and this app can't work together, and which one is behind.
    var mismatch: VersionMismatch? {
        guard !demo, state != nil else { return nil }
        // Down, refusing the token (`.offline`) or reconnecting: not answering, so never a mismatch. Mid-update it is.
        return VersionMismatch.decide(.init(
            answering: connection == .online || serverUpdating, api: serverApi, missing: missingRoutes, server: serverUpdate?.server, app: AppUpdate.shared.status?.app,
            appReplaceable: AppUpdate.isReplaceable))
    }

    /// The overlay covers the window (`VersionMismatchOverlay`). "Not now" hides it until the app or the server changes.
    var mismatchCovers: Bool { mismatch != nil && !mismatchDismissed }

    func phase(of m: VersionMismatch) -> MismatchPhase {
        switch m {
        case .server:
            if serverUpdating { return .updating(serverUpdate?.running?.step ?? "Restarting") }
            if missingRoutes.contains(.update) { return .command(updateCommand) }
            if let problem = serverUpdateProblem ?? serverUpdate?.error ?? serverUpdate?.server.blocked { return .failed(problem) }
            return .ready
        case .app:
            let updater = AppUpdate.shared
            // Client only: no server on this Mac builds the app.
            if AppUpdate.clientOnly { return .failed(AppUpdate.clientOnlyNote) }
            if let step = updater.step { return .updating(step) }
            // The server on this Mac builds the app, so it goes first.
            if updater.localServerTooOld { return .command(UpdateCommand.text(host: nil, os: nil)) }
            if let problem = updater.error ?? updater.status?.app?.blocked { return .failed(problem) }
            return .ready
        }
    }

    /// The update command is one to run on this Mac: for the server here, or over ssh to a paired box with a plain host.
    var updateCommandRunsHere: Bool { !isRemote || UpdateCommand.isHost(server.baseURL.host ?? "") }

    /// What to run when this window's server can't update itself.
    var updateCommand: String {
        UpdateCommand.text(host: isRemote ? server.baseURL.host ?? "" : nil, os: server.server?.os)
    }

    func applyUpdate(_ m: VersionMismatch) async {
        switch m {
        case .server: await updateServer()
        case .app: await AppUpdate.shared.update()
        }
    }

    /// A required route answered (`nil`) or failed. Anything but "no such route" says nothing about its version.
    func note(route: RequiredRoute, _ error: Error?) {
        guard let error else { missingRoutes.remove(route); return }
        if VersionMismatch.isMissingRoute(error) { missingRoutes.insert(route) }
    }

    /// What the server works with, and how far it is behind. On every (re)connect; the overlay repeats it while it is up.
    func loadCompat() async {
        guard !demo else { return }
        let generation = serverGeneration
        let info = try? await api.serverInfo()
        guard serverGeneration == generation else { return }
        if let info { serverApi = info.api }
        await loadServerUpdate()
        guard serverGeneration == generation else { return }
        await AppUpdate.shared.load()
        guard serverGeneration == generation else { return }
        // "Current" may be as of an old fetch of main: look again before believing it.
        let facts = VersionMismatch.Facts(api: serverApi, missing: missingRoutes)
        if facts.serverBehind, serverUpdate?.server.state == "current", let s = try? await api.checkUpdates(app: nil),
           serverGeneration == generation { serverUpdate = s }
        if facts.appBehind, AppUpdate.shared.status?.app?.state == "current" { await AppUpdate.shared.load(check: true) }
    }

    /// While the overlay is up: it goes away by itself, also when the update ran somewhere else.
    func recheckMismatch() async {
        guard mismatch != nil, !serverUpdating, !AppUpdate.shared.busy else { return }
        if missingRoutes.contains(.setup) { await loadSetup() }
        await loadCompat()
    }
}
