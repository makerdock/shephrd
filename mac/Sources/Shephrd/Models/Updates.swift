import Foundation

// Swift mirrors of packages/shared/src/update.ts (docs/API.md "Updates").

struct UpdateChange: Codable, Hashable, Sendable {
    var commit: String
    var subject: String
}

struct UpdateTarget: Codable, Hashable, Sendable {
    var commit: String?
    /// `current`, `available`, `custom` (has work that isn't in main) or `unknown`.
    var state: String
    var changes: [UpdateChange] = []
    var behind: Int
    var canApply: Bool
    var blocked: String?

    /// The one line Settings shows. `blocked` is shown beside it.
    var summary: String {
        switch state {
        case "current": return canApply ? "Updated on disk. Restart to use it." : "Up to date"
        case "available": return "\(behind) \(behind == 1 ? "change" : "changes") behind main"
        case "custom": return "A branch build: it has work that isn't in main, so it isn't updated"
        default: return "Built from a commit this server doesn't know"
        }
    }

    var short: String? { commit.map { String($0.prefix(7)) + ($0.hasSuffix("-dirty") ? " (edited)" : "") } }
}

struct UpdateStatus: Codable, Hashable, Sendable {
    struct Running: Codable, Hashable, Sendable {
        /// `server`.
        var target: String
        var step: String
    }

    var server: UpdateTarget
    var latest: UpdateChange?
    var checkedAt: Double?
    var running: Running?
    var error: String?
}

/// `ServerLifecycleEvent` (packages/shared/src/update.ts), the `server-lifecycle` event: the server says it is updating
/// (`updating`, with the step), about to exit and be started again (`restarting`), or that an update ended without a
/// restart (`ready`). Nothing replays it; a window that connects later reads `UpdateStatus.running`.
struct ServerLifecycle: Equatable, Sendable {
    var phase: String
    var step: String?
}

/// What the banner under the header says while the server is busy with itself (`ServerNoticeBanner`, RootView.swift).
enum ServerNotice: Equatable {
    /// The server is up and applying an update; it restarts when the steps are done.
    case updating(step: String?)
    /// The server is away because it said it would be: it is being started again.
    case restarting

    /// - `offline`: the event stream is down. The server said it was leaving (`restarting`), was in the middle of an
    ///   update, or this window asked for the update: it is restarting, not unreachable.
    /// - Online: an update's steps, from the event or from `UpdateStatus.running` (a window that connected mid-update).
    static func of(offline: Bool, online: Bool, lifecycle: ServerLifecycle?, requested: Bool, running: String?) -> ServerNotice? {
        if offline { return lifecycle != nil || requested ? .restarting : nil }
        guard online else { return nil }
        if let lifecycle { return lifecycle.phase == "restarting" ? .restarting : .updating(step: lifecycle.step) }
        if let running { return .updating(step: running) }
        return nil
    }
}
